use std::f32::consts::PI;
use std::sync::OnceLock;

const SAMPLE_RATE: u32 = 22_050;

static NORMAL_WAV: OnceLock<Vec<u8>> = OnceLock::new();
static CRITICAL_WAV: OnceLock<Vec<u8>> = OnceLock::new();

fn build_wav_from_samples(samples: &[i16]) -> Vec<u8> {
    let data_len = (samples.len() * std::mem::size_of::<i16>()) as u32;
    let riff_size = 36u32 + data_len;
    let byte_rate = SAMPLE_RATE * 2;

    let mut buf = Vec::with_capacity(44 + data_len as usize);
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&riff_size.to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
    buf.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    buf.extend_from_slice(&1u16.to_le_bytes()); // mono
    buf.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    buf.extend_from_slice(&byte_rate.to_le_bytes());
    buf.extend_from_slice(&2u16.to_le_bytes()); // block align
    buf.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_len.to_le_bytes());

    let last_idx = samples.len().saturating_sub(1);
    for (idx, &sample) in samples.iter().enumerate() {
        let safe = if idx == last_idx && !samples.is_empty() {
            0i16
        } else {
            sample
        };
        buf.extend_from_slice(&safe.to_le_bytes());
    }
    buf
}

fn envelope_attack_decay(lt: f32, dur: f32, attack_s: f32, decay_rate: f32, fade_out_s: f32) -> f32 {
    if lt < 0.0 || lt >= dur {
        return 0.0;
    }
    let attack = if lt < attack_s {
        (0.5 * PI * (lt / attack_s)).sin()
    } else {
        1.0
    };
    let decay = (-lt * decay_rate).exp();
    let tail_start = (dur - fade_out_s).max(0.0);
    let fade_out = if lt > tail_start && fade_out_s > 0.0 {
        let p = ((lt - tail_start) / fade_out_s).clamp(0.0, 1.0);
        (0.5 * PI * p).cos()
    } else {
        1.0
    };
    attack * decay * fade_out
}

fn synthesize_normal_wav() -> Vec<u8> {
    let dur = 0.180_f32;
    let count = (SAMPLE_RATE as f32 * dur).round() as usize;
    let mut samples = Vec::with_capacity(count);

    for i in 0..count {
        let t = i as f32 / SAMPLE_RATE as f32;
        let env = envelope_attack_decay(t, dur, 0.008, 22.0, 0.010);
        let wave = (2.0 * PI * 880.0 * t).sin() + 0.22 * (2.0 * PI * 1760.0 * t).sin();
        let val = (wave * env * 0.28 * i16::MAX as f32).clamp(i16::MIN as f32, i16::MAX as f32);
        samples.push(val as i16);
    }
    build_wav_from_samples(&samples)
}

fn synthesize_critical_wav() -> Vec<u8> {
    let dur = 0.320_f32;
    let count = (SAMPLE_RATE as f32 * dur).round() as usize;
    let mut samples = Vec::with_capacity(count);

    for i in 0..count {
        let t = i as f32 / SAMPLE_RATE as f32;
        let mut s = 0.0_f32;

        if t < 0.135 {
            let lt = t;
            let env = envelope_attack_decay(lt, 0.135, 0.007, 24.0, 0.010);
            let wave = (2.0 * PI * 784.0 * lt).sin() + 0.20 * (2.0 * PI * 1568.0 * lt).sin();
            s += wave * env * 0.30;
        }
        if t >= 0.140 {
            let lt = t - 0.140;
            let note_dur = dur - 0.140;
            let env = envelope_attack_decay(lt, note_dur, 0.007, 18.0, 0.012);
            let wave = (2.0 * PI * 1046.5 * lt).sin() + 0.22 * (2.0 * PI * 2093.0 * lt).sin();
            s += wave * env * 0.34;
        }

        let val = (s * i16::MAX as f32).clamp(i16::MIN as f32, i16::MAX as f32);
        samples.push(val as i16);
    }
    build_wav_from_samples(&samples)
}

pub fn normal_wav_bytes() -> &'static [u8] {
    NORMAL_WAV.get_or_init(synthesize_normal_wav).as_slice()
}

pub fn critical_wav_bytes() -> &'static [u8] {
    CRITICAL_WAV.get_or_init(synthesize_critical_wav).as_slice()
}

fn play_wav_static(wav: &'static [u8]) {
    #[cfg(windows)]
    {
        use windows::core::PCWSTR;
        use windows::Win32::Media::Audio::{PlaySoundW, SND_ASYNC, SND_MEMORY, SND_NODEFAULT};
        // SAFETY: `wav` points to a heap buffer leaked for `'static` inside `OnceLock`,
        // so it remains valid for the entire duration of asynchronous playback.
        unsafe {
            let _ = PlaySoundW(
                PCWSTR(wav.as_ptr().cast()),
                None,
                SND_MEMORY | SND_ASYNC | SND_NODEFAULT,
            );
        }
    }
    #[cfg(not(windows))]
    {
        let _ = wav;
    }
}

pub fn normalize_sound_mode(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "off" => "off",
        "all" => "all",
        _ => "critical",
    }
}

pub fn should_play(mode: &str, severity: &str) -> bool {
    match normalize_sound_mode(mode) {
        "off" => false,
        "all" => matches!(severity, "normal" | "critical"),
        _ => severity == "critical",
    }
}

pub fn play_raw_severity(severity: &str) {
    match severity {
        "critical" => play_wav_static(critical_wav_bytes()),
        "normal" => play_wav_static(normal_wav_bytes()),
        _ => {}
    }
}

pub fn play_for_severity(mode: &str, severity: &str) {
    if should_play(mode, severity) {
        play_raw_severity(severity);
    }
}

#[tauri::command]
pub fn play_notification_sound(
    state: tauri::State<'_, crate::settings::SettingsState>,
    severity: Option<String>,
    force: Option<bool>,
) {
    let sev = match severity.as_deref().map(str::trim) {
        Some("critical") => "critical",
        Some("none") => "none",
        _ => "normal",
    };
    if sev == "none" {
        return;
    }
    if force.unwrap_or(false) {
        play_raw_severity(sev);
    } else {
        let mode = state.notification_sound_mode();
        play_for_severity(&mode, sev);
    }
}

#[cfg(test)]
mod tests {
    use super::{critical_wav_bytes, normal_wav_bytes, should_play};

    fn assert_valid_wav(buf: &[u8]) {
        assert!((7_000..=25_000).contains(&buf.len()), "unexpected wav len: {}", buf.len());
        assert_eq!(&buf[0..4], b"RIFF");
        let riff_size = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]);
        assert_eq!(riff_size as usize + 8, buf.len());
        assert_eq!(&buf[8..12], b"WAVE");
        assert_eq!(&buf[12..16], b"fmt ");
        assert_eq!(&buf[36..40], b"data");
        let data_len = u32::from_le_bytes([buf[40], buf[41], buf[42], buf[43]]);
        assert_eq!(data_len as usize + 44, buf.len());

        let samples: Vec<i16> = buf[44..]
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]))
            .collect();
        assert!(!samples.is_empty());
        assert!(samples.iter().any(|&s| s.abs() > 1000));
        assert_eq!(*samples.last().unwrap(), 0);
    }

    #[test]
    fn wav_buffers_have_valid_riff_headers_and_static_addresses() {
        let n1 = normal_wav_bytes();
        let n2 = normal_wav_bytes();
        let c1 = critical_wav_bytes();
        let c2 = critical_wav_bytes();

        assert_valid_wav(n1);
        assert_valid_wav(c1);
        assert_eq!(n1.as_ptr(), n2.as_ptr());
        assert_eq!(c1.as_ptr(), c2.as_ptr());
        assert_ne!(n1.as_ptr(), c1.as_ptr());
        assert!(c1.len() > n1.len());
    }

    #[test]
    fn sound_mode_routing_rules() {
        assert!(!should_play("off", "none"));
        assert!(!should_play("off", "normal"));
        assert!(!should_play("off", "critical"));

        assert!(!should_play("critical", "none"));
        assert!(!should_play("critical", "normal"));
        assert!(should_play("critical", "critical"));

        assert!(!should_play("all", "none"));
        assert!(should_play("all", "normal"));
        assert!(should_play("all", "critical"));

        // Unknown mode falls back to critical-only.
        assert!(!should_play("weird", "normal"));
        assert!(should_play("weird", "critical"));
    }
}
