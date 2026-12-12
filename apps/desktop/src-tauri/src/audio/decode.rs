//! Decoding a song to samples at its own rate and depth (symphonia), and the seek and position
//! arithmetic the engine uses. Only the codecs bit-perfect mode promises are let through: FLAC,
//! ALAC, PCM (WAV and AIFF), MP3 and AAC. Anything else is `Unsupported`, and the page plays that
//! song through normal output.

use symphonia::core::codecs::audio::well_known::{
    CODEC_ID_AAC, CODEC_ID_ALAC, CODEC_ID_FLAC, CODEC_ID_MP3, CODEC_ID_PCM_F64BE_PLANAR,
    CODEC_ID_PCM_S32LE,
};
use symphonia::core::codecs::audio::{AudioCodecId, AudioDecoder, AudioDecoderOptions};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo, TrackType};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::units::{Time, TimeBase};

use super::format::SourceFormat;

/// The kinds of song bit-perfect mode plays (the PCM family is one kind: WAV and AIFF).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Codec {
    Flac,
    Alac,
    Pcm,
    Mp3,
    Aac,
}

impl Codec {
    pub fn lossless(self) -> bool {
        matches!(self, Codec::Flac | Codec::Alac | Codec::Pcm)
    }
}

/// The decoder for a codec id, or `None` when bit-perfect mode does not play it (Vorbis, Opus,
/// ADPCM and the rest go through normal output).
pub fn select(codec: AudioCodecId) -> Option<Codec> {
    match codec {
        CODEC_ID_FLAC => Some(Codec::Flac),
        CODEC_ID_ALAC => Some(Codec::Alac),
        CODEC_ID_MP3 => Some(Codec::Mp3),
        CODEC_ID_AAC => Some(Codec::Aac),
        // The PCM ids are one block: signed and unsigned integer and float in both byte orders.
        // A-law and µ-law come right after it and are left out: they are not linear samples.
        id if (CODEC_ID_PCM_S32LE..=CODEC_ID_PCM_F64BE_PLANAR).contains(&id) => Some(Codec::Pcm),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodeError {
    /// Not a format or codec this mode plays.
    Unsupported,
    /// The file is damaged.
    Malformed,
    /// The bytes did not come (network, cancelled).
    Io(String),
}

impl DecodeError {
    pub fn code(&self) -> String {
        match self {
            DecodeError::Unsupported => "unsupported-format".into(),
            DecodeError::Malformed => "malformed".into(),
            DecodeError::Io(code) => code.clone(),
        }
    }
}

fn map_error(error: SymphoniaError) -> DecodeError {
    match error {
        SymphoniaError::Unsupported(_) => DecodeError::Unsupported,
        SymphoniaError::IoError(e) => DecodeError::Io(io_code(&e)),
        _ => DecodeError::Malformed,
    }
}

/// The short code a failed read carries (`cancelled`, `network`, `http-404`, `too-large`).
fn io_code(error: &std::io::Error) -> String {
    let text = error.to_string();
    if text == "cancelled" || text == "network" || text == "too-large" || text.starts_with("http-")
    {
        text
    } else if error.kind() == std::io::ErrorKind::UnexpectedEof {
        "malformed".into()
    } else {
        "network".into()
    }
}

/// Milliseconds to frames at `rate` (rounded down).
pub fn ms_to_frames(ms: u64, rate: u32) -> u64 {
    (u128::from(ms) * u128::from(rate) / 1000) as u64
}

/// Frames to milliseconds at `rate` (rounded down).
pub fn frames_to_ms(frames: u64, rate: u32) -> u64 {
    if rate == 0 {
        return 0;
    }
    (u128::from(frames) * 1000 / u128::from(rate)) as u64
}

/// A track timestamp in its time base to frames at `rate`. With the usual 1/rate time base this is
/// the timestamp itself.
pub fn ts_to_frames(ts: i64, time_base: Option<TimeBase>, rate: u32) -> u64 {
    let ts = ts.max(0) as u128;
    match time_base {
        Some(tb) => {
            (ts * u128::from(tb.numer.get()) * u128::from(rate) / u128::from(tb.denom.get())) as u64
        }
        None => ts as u64,
    }
}

/// Where a seek lands: inside the song, and never at its very end (that would end the song at once;
/// the last half second plays instead).
pub fn clamp_seek_ms(ms: u64, duration_ms: Option<u64>) -> u64 {
    match duration_ms {
        Some(d) if d > 500 => ms.min(d - 500),
        Some(_) => 0,
        None => ms,
    }
}

/// Drops the first `skip` frames of `samples` (interleaved, `channels` wide) and lowers `skip` by
/// what was dropped. An accurate seek lands on the packet before the point asked for; the frames
/// up to the point itself are not played.
pub fn trim_front(samples: &mut Vec<f32>, channels: usize, skip: &mut u64) {
    if *skip == 0 || channels == 0 {
        return;
    }
    let frames = (samples.len() / channels) as u64;
    let dropped = frames.min(*skip);
    samples.drain(..dropped as usize * channels);
    *skip -= dropped;
}

/// Spreads a mono song across `channels` (both sides of a stereo device).
pub fn widen(samples: &[f32], channels: usize, out: &mut Vec<f32>) {
    out.clear();
    out.reserve(samples.len() * channels);
    for s in samples {
        for _ in 0..channels {
            out.push(*s);
        }
    }
}

/// The bit depth in an ALAC magic cookie (MP4 does not put it in the track): the 24-byte
/// ALACSpecificConfig, possibly behind its 12-byte `alac` atom header, has it at byte 5.
pub fn alac_bit_depth(cookie: &[u8]) -> Option<u32> {
    let config = match cookie.get(4..8) {
        Some(b"alac") => cookie.get(12..)?,
        _ => cookie,
    };
    if config.len() < 24 {
        return None;
    }
    let bits = u32::from(config[5]);
    matches!(bits, 16 | 20 | 24 | 32).then_some(bits)
}

/// An open song: the demuxer, its decoder and what is known about it.
pub struct Decoder {
    reader: Box<dyn FormatReader>,
    decoder: Box<dyn AudioDecoder>,
    track_id: u32,
    time_base: Option<TimeBase>,
    pub codec: Codec,
    pub format: SourceFormat,
    /// Frames in the song, when the container says.
    pub frames: Option<u64>,
    skip: u64,
    out: Vec<f32>,
    ended: bool,
}

impl Decoder {
    /// Opens the song: finds the container (with the content type as a hint), takes its first
    /// audio track and makes a decoder for it, refusing codecs outside `select`.
    pub fn open(source: Box<dyn MediaSource>, mime: Option<&str>) -> Result<Self, DecodeError> {
        let stream = MediaSourceStream::new(source, Default::default());
        let mut hint = Hint::new();
        if let Some(mime) = mime {
            hint.mime_type(mime);
        }
        let reader = symphonia::default::get_probe()
            .probe(
                &hint,
                stream,
                FormatOptions::default(),
                MetadataOptions::default(),
            )
            .map_err(map_error)?;
        let track = reader
            .default_track(TrackType::Audio)
            .ok_or(DecodeError::Unsupported)?;
        let params = track
            .codec_params
            .as_ref()
            .and_then(|p| p.audio())
            .ok_or(DecodeError::Unsupported)?
            .clone();
        let codec = select(params.codec).ok_or(DecodeError::Unsupported)?;
        let rate = params.sample_rate.ok_or(DecodeError::Unsupported)?;
        let channels = params
            .channels
            .as_ref()
            .map(|c| c.count())
            .filter(|n| *n > 0)
            .ok_or(DecodeError::Unsupported)?;
        let bits = if codec.lossless() {
            params.bits_per_sample.or_else(|| {
                (codec == Codec::Alac)
                    .then(|| params.extra_data.as_deref().and_then(alac_bit_depth))
                    .flatten()
            })
        } else {
            None
        };
        let track_id = track.id;
        let time_base = track.time_base;
        let frames = track.num_frames;
        let decoder = symphonia::default::get_codecs()
            .make_audio_decoder(&params, &AudioDecoderOptions::default())
            .map_err(map_error)?;
        Ok(Self {
            reader,
            decoder,
            track_id,
            time_base,
            codec,
            format: SourceFormat {
                rate,
                bits,
                channels: u16::try_from(channels).map_err(|_| DecodeError::Unsupported)?,
            },
            frames,
            skip: 0,
            out: Vec::new(),
            ended: false,
        })
    }

    pub fn duration_ms(&self) -> Option<u64> {
        self.frames.map(|f| frames_to_ms(f, self.format.rate))
    }

    pub fn ended(&self) -> bool {
        self.ended
    }

    /// The next block of interleaved samples at the song's own channel count; `None` at the end.
    /// A damaged packet is skipped, as players do; a read that fails ends with that error.
    pub fn next_block(&mut self) -> Result<Option<&[f32]>, DecodeError> {
        let channels = usize::from(self.format.channels);
        loop {
            if self.ended {
                return Ok(None);
            }
            let packet = match self.reader.next_packet() {
                Ok(Some(packet)) => packet,
                Ok(None) => {
                    self.ended = true;
                    return Ok(None);
                }
                Err(SymphoniaError::ResetRequired) => {
                    self.decoder.reset();
                    continue;
                }
                Err(e) => return Err(map_error(e)),
            };
            if packet.track_id != self.track_id {
                continue;
            }
            match self.decoder.decode(&packet) {
                Ok(buffer) => buffer.copy_to_vec_interleaved(&mut self.out),
                Err(SymphoniaError::DecodeError(_)) => continue,
                Err(e) => return Err(map_error(e)),
            }
            trim_front(&mut self.out, channels, &mut self.skip);
            if !self.out.is_empty() {
                return Ok(Some(&self.out));
            }
        }
    }

    /// Seeks to `ms` and answers the frame the next block starts at (the point asked for: frames
    /// before it are trimmed from the first block).
    pub fn seek_ms(&mut self, ms: u64) -> Result<u64, DecodeError> {
        let ms = clamp_seek_ms(ms, self.duration_ms());
        let seeked = self
            .reader
            .seek(
                SeekMode::Accurate,
                SeekTo::Time {
                    time: Time::from_millis_u64(ms),
                    track_id: Some(self.track_id),
                },
            )
            .map_err(map_error)?;
        self.decoder.reset();
        self.ended = false;
        let rate = self.format.rate;
        let required = ts_to_frames(seeked.required_ts.get(), self.time_base, rate);
        let actual = ts_to_frames(seeked.actual_ts.get(), self.time_base, rate);
        self.skip = required.saturating_sub(actual);
        Ok(required)
    }

    /// Back to the start (a gapless next song that has to wait after all).
    pub fn rewind(&mut self) -> Result<(), DecodeError> {
        self.seek_ms(0).map(|_| ())
    }
}

/// A timestamp's frames (used by tests to check the time-base arithmetic with symphonia's types).
#[cfg(test)]
fn ts_frames(ts: symphonia::core::units::Timestamp, tb: TimeBase, rate: u32) -> u64 {
    ts_to_frames(ts.get(), Some(tb), rate)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::io::Cursor;
    use symphonia::core::units::Timestamp;

    /// A WAV file of `frames` frames: 16-bit or 24-bit integer PCM, the sample value counting up.
    pub fn wav(rate: u32, bits: u16, channels: u16, frames: u32) -> Vec<u8> {
        let bytes_per = u32::from(bits / 8);
        let data_len = frames * u32::from(channels) * bytes_per;
        let mut v = Vec::new();
        v.extend_from_slice(b"RIFF");
        v.extend_from_slice(&(36 + data_len).to_le_bytes());
        v.extend_from_slice(b"WAVEfmt ");
        v.extend_from_slice(&16u32.to_le_bytes());
        v.extend_from_slice(&1u16.to_le_bytes());
        v.extend_from_slice(&channels.to_le_bytes());
        v.extend_from_slice(&rate.to_le_bytes());
        v.extend_from_slice(&(rate * u32::from(channels) * bytes_per).to_le_bytes());
        v.extend_from_slice(&(channels * (bits / 8)).to_le_bytes());
        v.extend_from_slice(&bits.to_le_bytes());
        v.extend_from_slice(b"data");
        v.extend_from_slice(&data_len.to_le_bytes());
        for i in 0..frames {
            for _ in 0..channels {
                let value = (i % 1000) as i32;
                v.extend_from_slice(&value.to_le_bytes()[..bytes_per as usize]);
            }
        }
        v
    }

    /// An AIFF file (big-endian 16-bit PCM).
    fn aiff(rate: u32, channels: u16, frames: u32) -> Vec<u8> {
        let data_len = frames * u32::from(channels) * 2;
        let mut v = Vec::new();
        v.extend_from_slice(b"FORM");
        v.extend_from_slice(&(4 + 26 + 16 + data_len).to_be_bytes());
        v.extend_from_slice(b"AIFFCOMM");
        v.extend_from_slice(&18u32.to_be_bytes());
        v.extend_from_slice(&channels.to_be_bytes());
        v.extend_from_slice(&frames.to_be_bytes());
        v.extend_from_slice(&16u16.to_be_bytes());
        v.extend_from_slice(&extended(rate));
        v.extend_from_slice(b"SSND");
        v.extend_from_slice(&(8 + data_len).to_be_bytes());
        v.extend_from_slice(&[0u8; 8]);
        for i in 0..frames * u32::from(channels) {
            v.extend_from_slice(&((i % 1000) as i16).to_be_bytes());
        }
        v
    }

    /// An 80-bit IEEE extended float for a whole number (AIFF's sample rate).
    fn extended(value: u32) -> [u8; 10] {
        let mut out = [0u8; 10];
        let shift = value.leading_zeros();
        let exponent = 16383 + 31 - shift as u16;
        out[..2].copy_from_slice(&exponent.to_be_bytes());
        let mantissa = u64::from(value) << (32 + shift);
        out[2..].copy_from_slice(&mantissa.to_be_bytes());
        out
    }

    pub fn open_bytes(bytes: Vec<u8>, mime: Option<&str>) -> Result<Decoder, DecodeError> {
        Decoder::open(Box::new(Cursor::new(bytes)), mime)
    }

    fn all_frames(decoder: &mut Decoder) -> Vec<f32> {
        let mut all = Vec::new();
        while let Some(block) = decoder.next_block().unwrap() {
            all.extend_from_slice(block);
        }
        all
    }

    #[test]
    fn the_codecs_bit_perfect_promises_are_selected() {
        use symphonia::core::codecs::audio::well_known::{
            CODEC_ID_PCM_ALAW, CODEC_ID_PCM_F32LE, CODEC_ID_PCM_S16LE, CODEC_ID_PCM_S24BE,
            CODEC_ID_VORBIS,
        };
        assert_eq!(select(CODEC_ID_FLAC), Some(Codec::Flac));
        assert_eq!(select(CODEC_ID_ALAC), Some(Codec::Alac));
        assert_eq!(select(CODEC_ID_MP3), Some(Codec::Mp3));
        assert_eq!(select(CODEC_ID_AAC), Some(Codec::Aac));
        assert_eq!(select(CODEC_ID_PCM_S16LE), Some(Codec::Pcm));
        assert_eq!(select(CODEC_ID_PCM_S24BE), Some(Codec::Pcm));
        assert_eq!(select(CODEC_ID_PCM_F32LE), Some(Codec::Pcm));
        assert_eq!(select(CODEC_ID_PCM_ALAW), None);
        assert_eq!(select(CODEC_ID_VORBIS), None);
        assert!(Codec::Flac.lossless() && Codec::Pcm.lossless() && !Codec::Mp3.lossless());
    }

    #[test]
    fn a_24_bit_96k_wav_opens_at_its_own_format() {
        let decoder = open_bytes(wav(96_000, 24, 2, 9_600), Some("audio/wav")).unwrap();
        assert_eq!(decoder.codec, Codec::Pcm);
        assert_eq!(
            decoder.format,
            SourceFormat {
                rate: 96_000,
                bits: Some(24),
                channels: 2
            }
        );
        assert_eq!(decoder.frames, Some(9_600));
        assert_eq!(decoder.duration_ms(), Some(100));
    }

    #[test]
    fn an_aiff_opens_without_a_hint() {
        let mut decoder = open_bytes(aiff(44_100, 1, 4_410), None).unwrap();
        assert_eq!(decoder.codec, Codec::Pcm);
        assert_eq!(decoder.format.rate, 44_100);
        assert_eq!(decoder.format.bits, Some(16));
        assert_eq!(decoder.format.channels, 1);
        assert_eq!(all_frames(&mut decoder).len(), 4_410);
    }

    #[test]
    fn samples_come_out_unchanged() {
        let mut decoder = open_bytes(wav(44_100, 16, 2, 2_000), None).unwrap();
        let all = all_frames(&mut decoder);
        assert_eq!(all.len(), 4_000);
        // Frame 7, left: the integer 7 as a 16-bit sample, exactly.
        assert_eq!(all[14], 7.0 / 32_768.0);
        assert_eq!((all[14] * 32_768.0) as i32, 7);
        assert!(decoder.ended());
    }

    #[test]
    fn something_that_is_not_audio_is_unsupported() {
        let err = open_bytes(b"<html>not a song</html>".repeat(20), None).err();
        assert_eq!(err, Some(DecodeError::Unsupported));
        assert_eq!(DecodeError::Unsupported.code(), "unsupported-format");
    }

    #[test]
    fn a_seek_lands_on_the_frame_asked_for() {
        let mut decoder = open_bytes(wav(48_000, 16, 2, 48_000), None).unwrap();
        let at = decoder.seek_ms(250).unwrap();
        assert_eq!(at, 12_000);
        let first = decoder.next_block().unwrap().unwrap().to_vec();
        // Sample values count frames modulo 1000: frame 12,000 is 0, 12,001 is 1.
        assert_eq!((first[0] * 32_768.0).round() as i32, 0);
        assert_eq!((first[2] * 32_768.0).round() as i32, 1);
        let rest = all_frames(&mut decoder).len() + first.len();
        assert_eq!(rest, (48_000 - 12_000) * 2);
    }

    #[test]
    fn a_seek_past_the_end_plays_the_last_half_second() {
        let mut decoder = open_bytes(wav(48_000, 16, 2, 96_000), None).unwrap();
        assert_eq!(decoder.seek_ms(10_000).unwrap(), 72_000);
        decoder.rewind().unwrap();
        assert_eq!(all_frames(&mut decoder).len(), 96_000 * 2);
    }

    #[test]
    fn alac_reads_its_bit_depth_from_the_cookie() {
        let mut config = vec![0u8; 24];
        config[5] = 24;
        assert_eq!(alac_bit_depth(&config), Some(24));
        let mut atom = vec![0, 0, 0, 36];
        atom.extend_from_slice(b"alac");
        atom.extend_from_slice(&[0; 4]);
        config[5] = 16;
        atom.extend_from_slice(&config);
        assert_eq!(alac_bit_depth(&atom), Some(16));
        assert_eq!(alac_bit_depth(&[0; 10]), None);
        config[5] = 7;
        assert_eq!(alac_bit_depth(&config), None);
    }

    #[test]
    fn seek_math() {
        assert_eq!(ms_to_frames(1_500, 44_100), 66_150);
        assert_eq!(ms_to_frames(1, 96_000), 96);
        assert_eq!(frames_to_ms(66_150, 44_100), 1_500);
        assert_eq!(frames_to_ms(5, 0), 0);
        assert_eq!(clamp_seek_ms(9_000, Some(10_000)), 9_000);
        assert_eq!(clamp_seek_ms(10_000, Some(10_000)), 9_500);
        assert_eq!(clamp_seek_ms(300, Some(400)), 0);
        assert_eq!(clamp_seek_ms(300, None), 300);
        // A 1/1000 time base (some MP4s) at 44.1 kHz.
        let tb = TimeBase::try_new(1, 1000).unwrap();
        assert_eq!(ts_frames(Timestamp::new(2_000), tb, 44_100), 88_200);
        assert_eq!(ts_to_frames(-5, None, 44_100), 0);
        // Hours of 192 kHz do not overflow.
        assert_eq!(ms_to_frames(10 * 3_600_000, 192_000), 6_912_000_000);
    }

    #[test]
    fn trimming_drops_whole_frames_across_blocks() {
        let mut skip = 3;
        let mut block = vec![0.0, 0.0, 1.0, 1.0];
        trim_front(&mut block, 2, &mut skip);
        assert!(block.is_empty());
        assert_eq!(skip, 1);
        let mut block = vec![2.0, 2.0, 3.0, 3.0, 4.0, 4.0];
        trim_front(&mut block, 2, &mut skip);
        assert_eq!(block, vec![3.0, 3.0, 4.0, 4.0]);
        assert_eq!(skip, 0);
    }

    #[test]
    fn mono_is_spread_to_both_sides() {
        let mut out = Vec::new();
        widen(&[0.25, -0.5], 2, &mut out);
        assert_eq!(out, vec![0.25, 0.25, -0.5, -0.5]);
    }
}
