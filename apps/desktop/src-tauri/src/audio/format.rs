//! Which device format a song gets in bit-perfect mode (ADR 0035). Pure: the platform output lists
//! what the device can do, this picks the format that carries the song's samples unchanged, or says
//! why none can (and the page plays the song through normal output instead).

use serde::Serialize;

/// The song as decoded: its own sample rate, bit depth (`None` for lossy codecs, which have none)
/// and channel count.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceFormat {
    pub rate: u32,
    pub bits: Option<u32>,
    pub channels: u16,
}

/// One physical format the device offers: linear PCM over a sample-rate range.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PhysicalFormat {
    pub min_rate: f64,
    pub max_rate: f64,
    pub bits: u32,
    pub float: bool,
    pub channels: u32,
}

/// The format the device is set to for a song.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceFormat {
    /// Index into the list the device gave (the platform sets that entry).
    #[serde(skip)]
    pub index: usize,
    pub rate: u32,
    pub bits: u32,
    pub float: bool,
    /// Channels the engine sends: a mono song goes to both sides of a stereo device.
    pub channels: u16,
}

/// Why a song cannot play bit-perfect on this device. Each is a code the page shows as a plain
/// sentence before it plays the song through normal output.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The device has no format at the song's sample rate (macOS would resample it).
    Rate,
    /// The device's formats at that rate are narrower than the song (24-bit song, 16-bit device).
    Bits,
    /// More channels than the device has.
    Channels,
    /// The device listed no linear PCM formats at all.
    NoFormats,
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Refusal::Rate => "rate-unsupported",
            Refusal::Bits => "bits-unsupported",
            Refusal::Channels => "channels-unsupported",
            Refusal::NoFormats => "device-refused",
        }
    }
}

/// A float sample holds a 24-bit integer exactly (24-bit mantissa), so a float device format is
/// still bit-transparent for songs up to 24 bits with the volume left alone.
const FLOAT_EXACT_BITS: u32 = 24;

fn covers(format: &PhysicalFormat, rate: u32) -> bool {
    let rate = f64::from(rate);
    // Rates are whole numbers; a range given as 44099.99..44100.01 still covers 44100.
    format.min_rate - 0.5 <= rate && rate <= format.max_rate + 0.5
}

/// Picks the device format for `source`, best first:
/// 1. integer at exactly the song's bit depth;
/// 2. the narrowest wider integer (a 16-bit song in a 24-bit word is unchanged);
/// 3. 32-bit float when the song has at most 24 bits.
///
/// Songs over 24 bits are refused: the engine carries samples as 32-bit float.
///
/// The sample rate must match exactly: a device that cannot run at the song's rate refuses, since
/// macOS would resample. Lossy songs (no bit depth) take the widest integer, else float.
pub fn negotiate(
    source: &SourceFormat,
    formats: &[PhysicalFormat],
) -> Result<DeviceFormat, Refusal> {
    if formats.is_empty() {
        return Err(Refusal::NoFormats);
    }
    let wanted_channels = u32::from(source.channels.max(1));
    let at_rate: Vec<(usize, &PhysicalFormat)> = formats
        .iter()
        .enumerate()
        .filter(|(_, f)| covers(f, source.rate))
        .collect();
    if at_rate.is_empty() {
        return Err(Refusal::Rate);
    }
    let roomy: Vec<(usize, &PhysicalFormat)> = at_rate
        .iter()
        .copied()
        .filter(|(_, f)| f.channels >= wanted_channels)
        .collect();
    if roomy.is_empty() {
        return Err(Refusal::Channels);
    }
    // The ring and the output unit carry 32-bit float, exact for integers up to 24 bits; a wider
    // song would lose its lowest bits, so it is not played as bit-perfect.
    if source.bits.is_some_and(|bits| bits > FLOAT_EXACT_BITS) {
        return Err(Refusal::Bits);
    }
    let pick = match source.bits {
        Some(bits) => roomy
            .iter()
            .filter(|(_, f)| !f.float && f.bits == bits)
            .min_by_key(|(_, f)| f.channels)
            .or_else(|| {
                roomy
                    .iter()
                    .filter(|(_, f)| !f.float && f.bits > bits)
                    .min_by_key(|(_, f)| (f.bits, f.channels))
            })
            .or_else(|| {
                (bits <= FLOAT_EXACT_BITS)
                    .then(|| {
                        roomy
                            .iter()
                            .filter(|(_, f)| f.float && f.bits == 32)
                            .min_by_key(|(_, f)| f.channels)
                    })
                    .flatten()
            }),
        None => roomy
            .iter()
            .filter(|(_, f)| !f.float)
            .max_by_key(|(_, f)| (f.bits, std::cmp::Reverse(f.channels)))
            .or_else(|| roomy.iter().find(|(_, f)| f.float)),
    };
    let Some((index, format)) = pick else {
        return Err(Refusal::Bits);
    };
    // A mono song plays on both sides when the device has two.
    let channels = if source.channels <= 1 && format.channels >= 2 {
        2
    } else {
        source.channels.max(1)
    };
    Ok(DeviceFormat {
        index: *index,
        rate: source.rate,
        bits: format.bits,
        float: format.float,
        channels,
    })
}

/// Whether the next song can follow without reopening the device: same rate, same channels on the
/// wire and the same device format. A rate change needs the device to re-lock (a short gap).
pub fn continues(current: &DeviceFormat, next: &DeviceFormat) -> bool {
    current == next
}

#[cfg(test)]
mod tests {
    use super::*;

    fn int(rate: f64, bits: u32) -> PhysicalFormat {
        PhysicalFormat {
            min_rate: rate,
            max_rate: rate,
            bits,
            float: false,
            channels: 2,
        }
    }

    fn float(min: f64, max: f64) -> PhysicalFormat {
        PhysicalFormat {
            min_rate: min,
            max_rate: max,
            bits: 32,
            float: true,
            channels: 2,
        }
    }

    fn song(rate: u32, bits: Option<u32>, channels: u16) -> SourceFormat {
        SourceFormat {
            rate,
            bits,
            channels,
        }
    }

    /// A USB DAC: 16 and 24-bit integer at the usual rates, float on top.
    fn dac() -> Vec<PhysicalFormat> {
        let mut formats = Vec::new();
        for rate in [44_100.0, 48_000.0, 88_200.0, 96_000.0, 176_400.0, 192_000.0] {
            formats.push(int(rate, 16));
            formats.push(int(rate, 24));
        }
        formats.push(float(44_100.0, 192_000.0));
        formats
    }

    #[test]
    fn a_24_bit_96k_song_gets_24_bit_integer_at_96k() {
        let chosen = negotiate(&song(96_000, Some(24), 2), &dac()).unwrap();
        assert_eq!(
            (chosen.rate, chosen.bits, chosen.float),
            (96_000, 24, false)
        );
        assert_eq!(dac()[chosen.index], int(96_000.0, 24));
    }

    #[test]
    fn a_16_bit_cd_song_gets_16_bit_integer_before_a_wider_one() {
        let chosen = negotiate(&song(44_100, Some(16), 2), &dac()).unwrap();
        assert_eq!((chosen.bits, chosen.float), (16, false));
    }

    #[test]
    fn a_16_bit_song_rides_in_a_24_bit_word_when_that_is_all_there_is() {
        let formats = [int(44_100.0, 24), int(44_100.0, 32)];
        let chosen = negotiate(&song(44_100, Some(16), 2), &formats).unwrap();
        assert_eq!(chosen.bits, 24);
        assert_eq!(chosen.index, 0);
    }

    #[test]
    fn float_carries_up_to_24_bits_but_not_32() {
        let formats = [float(44_100.0, 96_000.0)];
        let chosen = negotiate(&song(96_000, Some(24), 2), &formats).unwrap();
        assert!(chosen.float);
        assert_eq!(
            negotiate(&song(96_000, Some(32), 2), &formats),
            Err(Refusal::Bits)
        );
    }

    #[test]
    fn a_32_bit_song_is_refused_even_on_a_32_bit_device() {
        let formats = [int(96_000.0, 32), float(44_100.0, 96_000.0)];
        assert_eq!(
            negotiate(&song(96_000, Some(32), 2), &formats),
            Err(Refusal::Bits)
        );
    }

    #[test]
    fn a_rate_the_device_cannot_run_at_is_refused_not_resampled() {
        let formats = [int(44_100.0, 24), int(48_000.0, 24)];
        assert_eq!(
            negotiate(&song(96_000, Some(24), 2), &formats),
            Err(Refusal::Rate)
        );
        assert_eq!(Refusal::Rate.code(), "rate-unsupported");
    }

    #[test]
    fn a_24_bit_song_on_a_16_bit_device_is_refused() {
        let formats = [int(48_000.0, 16)];
        assert_eq!(
            negotiate(&song(48_000, Some(24), 2), &formats),
            Err(Refusal::Bits)
        );
    }

    #[test]
    fn more_channels_than_the_device_has_is_refused() {
        assert_eq!(
            negotiate(&song(48_000, Some(24), 6), &dac()),
            Err(Refusal::Channels)
        );
    }

    #[test]
    fn a_mono_song_goes_to_both_sides() {
        let chosen = negotiate(&song(44_100, Some(16), 1), &dac()).unwrap();
        assert_eq!(chosen.channels, 2);
    }

    #[test]
    fn a_lossy_song_takes_the_widest_integer() {
        let chosen = negotiate(&song(44_100, None, 2), &dac()).unwrap();
        assert_eq!((chosen.bits, chosen.float), (24, false));
        let chosen = negotiate(&song(44_100, None, 2), &[float(8_000.0, 96_000.0)]).unwrap();
        assert!(chosen.float);
    }

    #[test]
    fn a_device_with_no_formats_refuses() {
        assert_eq!(
            negotiate(&song(44_100, Some(16), 2), &[]),
            Err(Refusal::NoFormats)
        );
    }

    #[test]
    fn a_rate_inside_a_range_counts() {
        let formats = [PhysicalFormat {
            min_rate: 44_099.99,
            max_rate: 44_100.01,
            bits: 24,
            float: false,
            channels: 2,
        }];
        assert!(negotiate(&song(44_100, Some(24), 2), &formats).is_ok());
    }

    #[test]
    fn gapless_only_when_the_device_format_stays_the_same() {
        let a = negotiate(&song(44_100, Some(16), 2), &dac()).unwrap();
        let b = negotiate(&song(44_100, Some(16), 2), &dac()).unwrap();
        let c = negotiate(&song(96_000, Some(24), 2), &dac()).unwrap();
        let d = negotiate(&song(44_100, Some(24), 2), &dac()).unwrap();
        assert!(continues(&a, &b));
        assert!(!continues(&a, &c));
        assert!(!continues(&a, &d));
    }
}
