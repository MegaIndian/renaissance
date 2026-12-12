//! macOS exclusive output (ADR 0035): CoreAudio hog mode on the chosen device, its nominal sample
//! rate and physical format set to the song's, and a HAL output unit fed 32-bit float at that rate.
//! A float sample carries up to 24-bit integers exactly and nothing scales it (no volume), so the
//! device gets the song's own samples. While the app holds the device, other apps are silent.

use std::sync::Arc;

use coreaudio::audio_unit::audio_format::{AudioFormat, LinearPcmFlags};
use coreaudio::audio_unit::macos_helpers::{
    audio_unit_from_device_id, get_audio_device_ids, get_audio_device_supports_scope,
    get_default_device_id, get_device_id_from_name, get_device_name, get_hogging_pid,
    get_supported_physical_stream_formats, set_device_physical_stream_format,
    set_device_sample_rate, toggle_hog_mode,
};
use coreaudio::audio_unit::render_callback::{data, Args};
use coreaudio::audio_unit::{AudioUnit, Element, SampleFormat, Scope, StreamFormat};

use super::format::{negotiate, DeviceFormat, PhysicalFormat, Refusal, SourceFormat};
use super::output::{DeviceInfo, ExclusiveOutput, OpenError, Shared};

/// Output devices with their names; the system default is marked.
pub fn devices() -> Vec<DeviceInfo> {
    let default = get_default_device_id(false);
    let Ok(ids) = get_audio_device_ids() else {
        return Vec::new();
    };
    ids.into_iter()
        .filter(|id| get_audio_device_supports_scope(*id, Scope::Output).unwrap_or(false))
        .filter_map(|id| {
            let name = get_device_name(id).ok()?;
            Some(DeviceInfo {
                id: name.clone(),
                name,
                default: Some(id) == default,
            })
        })
        .collect()
}

/// The device's linear PCM formats, each with the description CoreAudio gave (to set it back).
fn physical_formats(
    device: u32,
) -> Result<
    Vec<(
        PhysicalFormat,
        objc2_core_audio_types::AudioStreamBasicDescription,
    )>,
    OpenError,
> {
    let all = get_supported_physical_stream_formats(device).map_err(|_| OpenError::Refused)?;
    Ok(all
        .into_iter()
        .filter_map(|ranged| {
            let asbd = ranged.mFormat;
            let Some(AudioFormat::LinearPCM(flags)) =
                AudioFormat::from_format_and_flag(asbd.mFormatID, Some(asbd.mFormatFlags))
            else {
                return None;
            };
            let float = flags.contains(LinearPcmFlags::IS_FLOAT);
            let int = flags.contains(LinearPcmFlags::IS_SIGNED_INTEGER);
            if float == int {
                return None;
            }
            Some((
                PhysicalFormat {
                    min_rate: ranged.mSampleRateRange.mMinimum,
                    max_rate: ranged.mSampleRateRange.mMaximum,
                    bits: asbd.mBitsPerChannel,
                    float,
                    channels: asbd.mChannelsPerFrame,
                },
                asbd,
            ))
        })
        .collect())
}

pub struct CoreAudioOutput {
    unit: AudioUnit,
    device: u32,
    name: String,
    formats: Vec<PhysicalFormat>,
    chosen: DeviceFormat,
    hogged: bool,
    running: bool,
}

fn release(device: u32) {
    // Only gives the device back when this process holds it.
    if get_hogging_pid(device).ok() == Some(std::process::id() as i32) {
        let _ = toggle_hog_mode(device);
    }
}

/// Opens `device` (by name; `None` is the system default) for `source`: picks the device format,
/// takes the device for this app alone, sets its rate and physical format, and wires the render
/// callback to `shared`. Any refusal gives the device back before answering.
pub fn open(
    device: Option<&str>,
    source: &SourceFormat,
    shared: Arc<Shared>,
) -> Result<Box<dyn ExclusiveOutput>, OpenError> {
    let id = match device {
        Some(name) => get_device_id_from_name(name, false).ok_or(OpenError::Missing)?,
        None => get_default_device_id(false).ok_or(OpenError::Missing)?,
    };
    let name = get_device_name(id).unwrap_or_default();
    let listed = physical_formats(id)?;
    let formats: Vec<PhysicalFormat> = listed.iter().map(|(f, _)| *f).collect();
    let chosen = negotiate(source, &formats).map_err(OpenError::Format)?;

    let own = std::process::id() as i32;
    let holder = get_hogging_pid(id).map_err(|_| OpenError::Refused)?;
    let hogged = match holder {
        -1 => {
            let now = toggle_hog_mode(id).map_err(|_| OpenError::Refused)?;
            if now != own {
                return Err(OpenError::Busy);
            }
            true
        }
        pid if pid == own => true,
        _ => return Err(OpenError::Busy),
    };
    let fail = |error: OpenError| {
        if hogged {
            release(id);
        }
        error
    };

    set_device_sample_rate(id, f64::from(chosen.rate)).map_err(|_| fail(OpenError::Refused))?;
    let mut physical = listed[chosen.index].1;
    physical.mSampleRate = f64::from(chosen.rate);
    set_device_physical_stream_format(id, physical).map_err(|_| fail(OpenError::Refused))?;

    let mut unit = audio_unit_from_device_id(id, false).map_err(|_| fail(OpenError::Refused))?;
    let stream = StreamFormat {
        sample_rate: f64::from(chosen.rate),
        sample_format: SampleFormat::F32,
        flags: LinearPcmFlags::IS_FLOAT | LinearPcmFlags::IS_PACKED,
        channels: u32::from(chosen.channels),
    };
    unit.set_stream_format(stream, Scope::Input, Element::Output)
        .map_err(|_| fail(OpenError::Refused))?;
    let render = Arc::clone(&shared);
    unit.set_render_callback(move |args: Args<data::Interleaved<f32>>| {
        render.render(args.data.buffer);
        Ok(())
    })
    .map_err(|_| fail(OpenError::Refused))?;

    // Debug builds log what the device was set to (the manual run on a locked Mac reads this).
    #[cfg(debug_assertions)]
    eprintln!(
        "coreaudio: {name} (device {id}): {} Hz, {}-bit {}, {} ch; physical {} Hz {}-bit; hog pid {:?} (this app {own})",
        chosen.rate,
        chosen.bits,
        if chosen.float { "float" } else { "integer" },
        chosen.channels,
        physical.mSampleRate,
        physical.mBitsPerChannel,
        get_hogging_pid(id),
    );
    Ok(Box::new(CoreAudioOutput {
        unit,
        device: id,
        name,
        formats,
        chosen,
        hogged,
        running: false,
    }))
}

impl ExclusiveOutput for CoreAudioOutput {
    fn format(&self) -> DeviceFormat {
        self.chosen
    }

    fn device_name(&self) -> &str {
        &self.name
    }

    fn negotiate(&self, source: &SourceFormat) -> Result<DeviceFormat, Refusal> {
        negotiate(source, &self.formats)
    }

    fn start(&mut self) -> Result<(), OpenError> {
        if !self.running {
            self.unit.start().map_err(|_| OpenError::Refused)?;
            self.running = true;
        }
        Ok(())
    }

    fn stop(&mut self) {
        if self.running {
            let _ = self.unit.stop();
            self.running = false;
        }
    }
}

impl Drop for CoreAudioOutput {
    fn drop(&mut self) {
        self.stop();
        if self.hogged {
            release(self.device);
        }
    }
}
