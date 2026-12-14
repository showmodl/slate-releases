use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaState {
    pub has_session: bool,
    pub title: String,
    pub artist: String,
    pub is_playing: bool,
    pub volume: u32,
    pub muted: bool,
    pub system_volume: u32,
    pub system_muted: bool,
    pub volume_target: String,
    pub is_app_volume: bool,
    pub active_media_process: Option<String>,
    pub output_device: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppAudioSession {
    pub process_name: String,
    pub display_name: String,
    pub volume: u8,
    pub muted: bool,
    pub is_active: bool,
    pub peak: f32,
    pub is_audible: bool,
    pub is_registered_game: bool,
    pub icon_data_url: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioMixerState {
    pub master_volume: u8,
    pub master_muted: bool,
    pub master_peak: f32,
    pub active_media_process: Option<String>,
    pub sessions: Vec<AppAudioSession>,
}

pub fn normalize_process_stem(proc_name: &str) -> String {
    proc_name
        .trim()
        .strip_suffix(".exe")
        .or_else(|| proc_name.trim().strip_suffix(".EXE"))
        .unwrap_or(proc_name.trim())
        .to_ascii_lowercase()
}

pub fn resolve_session_display_name(proc_stem: &str, raw_session_name: Option<&str>) -> String {
    let lower = normalize_process_stem(proc_stem);
    match lower.as_str() {
        "chrome" => return "Chrome".to_string(),
        "msedge" => return "Edge".to_string(),
        "firefox" => return "Firefox".to_string(),
        "browser" => return "Яндекс".to_string(),
        "yandexmusic" => return "Яндекс Музыка".to_string(),
        "spotify" => return "Spotify".to_string(),
        "telegram" => return "Telegram".to_string(),
        "discord" => return "Discord".to_string(),
        "vlc" => return "VLC".to_string(),
        "opera" => return "Opera".to_string(),
        "brave" => return "Brave".to_string(),
        "vivaldi" => return "Vivaldi".to_string(),
        "aimp" => return "AIMP".to_string(),
        "foobar2000" => return "foobar2000".to_string(),
        "steam" | "steamwebhelper" => return "Steam".to_string(),
        _ => {}
    }

    if let Some(raw) = raw_session_name.map(str::trim)
        && !raw.is_empty()
        && !raw.starts_with('@')
    {
        return raw.to_string();
    }

    let mut chars = lower.chars();
    match chars.next() {
        None => "Приложение".to_string(),
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
    }
}

pub fn sort_app_sessions(sessions: &mut [AppAudioSession], active_media_proc: Option<&str>) {
    let active_norm = active_media_proc.map(normalize_process_stem);
    sessions.sort_by(|a, b| {
        let a_media = active_norm.as_deref() == Some(a.process_name.as_str());
        let b_media = active_norm.as_deref() == Some(b.process_name.as_str());
        b.is_audible
            .cmp(&a.is_audible)
            .then_with(|| b_media.cmp(&a_media))
            .then_with(|| b.is_active.cmp(&a.is_active))
            .then_with(|| {
                a.display_name
                    .to_ascii_lowercase()
                    .cmp(&b.display_name.to_ascii_lowercase())
            })
            .then_with(|| a.process_name.cmp(&b.process_name))
    });
}

pub fn aumid_matches_process(aumid: &str, proc_stem: &str) -> bool {
    let norm_aumid = aumid.trim().to_ascii_lowercase();
    let norm_proc = proc_stem
        .trim()
        .strip_suffix(".exe")
        .unwrap_or(proc_stem.trim())
        .to_ascii_lowercase();
    if norm_aumid.is_empty() || norm_proc.is_empty() {
        return false;
    }

    let aumid_stem = norm_aumid
        .rsplit(['\\', '/', '!'])
        .next()
        .unwrap_or(&norm_aumid)
        .strip_suffix(".exe")
        .unwrap_or(&norm_aumid);
    if aumid_stem == norm_proc {
        return true;
    }
    if norm_proc.len() >= 3 && norm_aumid.contains(&norm_proc) {
        return true;
    }

    const ALIASES: &[(&[&str], &[&str])] = &[
        (&["spotify"], &["spotify"]),
        (&["msedge", "microsoftedge", "edge"], &["msedge"]),
        (&["chrome"], &["chrome"]),
        (&["firefox", "308046b0af4a39cb"], &["firefox"]),
        (&["yandex"], &["browser", "yandex", "yandexmusic"]),
        (&["telegram"], &["telegram"]),
        (&["discord"], &["discord"]),
        (&["vlc"], &["vlc"]),
        (&["opera"], &["opera"]),
        (&["brave"], &["brave"]),
        (&["vivaldi"], &["vivaldi"]),
        (&["aimp"], &["aimp"]),
        (&["foobar"], &["foobar2000"]),
        (&["itunes", "applemusic"], &["itunes", "applemusic"]),
    ];

    for (aumid_keys, proc_keys) in ALIASES {
        if aumid_keys.iter().any(|k| norm_aumid.contains(k))
            && proc_keys.iter().any(|p| norm_proc == *p)
        {
            return true;
        }
    }
    false
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputDevice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[cfg(windows)]
mod win_impl {
    use super::{
        aumid_matches_process, normalize_process_stem, resolve_session_display_name,
        sort_app_sessions, AppAudioSession, AudioMixerState, AudioOutputDevice, MediaState,
    };
    use core::ffi::c_void;
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::{Mutex, OnceLock};

    static PROCESS_ICON_CACHE: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();

    fn get_cached_process_icon(proc_stem: &str, full_path: &str) -> Option<String> {
        let key = proc_stem.trim().to_ascii_lowercase();
        if key.is_empty() {
            return None;
        }
        let cache = PROCESS_ICON_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(guard) = cache.lock()
            && let Some(cached) = guard.get(&key)
        {
            return cached.clone();
        }
        let trimmed_path = full_path.trim();
        if trimmed_path.is_empty() {
            return None;
        }
        let extracted = crate::system_app::extract_path_icon_data_url(trimmed_path);
        if let Ok(mut guard) = cache.lock() {
            guard.insert(key, extracted.clone());
        }
        extracted
    }
    use windows::core::{GUID, HSTRING, IUnknown, IUnknown_Vtbl, Interface, PCWSTR, PWSTR};
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSessionManager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus,
    };
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Foundation::{BOOL, CloseHandle, HANDLE, RPC_E_CHANGED_MODE, S_OK};
    use windows::Win32::Media::Audio::Endpoints::{
        IAudioEndpointVolume, IAudioMeterInformation,
    };
    use windows::Win32::Media::Audio::{
        eCommunications, eConsole, eMultimedia, eRender, AudioSessionStateActive,
        IAudioSessionControl, IAudioSessionControl2, IAudioSessionManager2, IMMDevice,
        IMMDeviceEnumerator, ISimpleAudioVolume, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED, STGM_READ,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW,
    };
    use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;

    const CLSID_POLICY_CONFIG: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);
    const IID_IPOLICY_CONFIG: GUID = GUID::from_u128(0xf8679f50_850a_41cf_9c72_430f290290c8);

    #[repr(C)]
    pub(super) struct IPolicyConfigVtbl {
        pub base: IUnknown_Vtbl,
        pub _pad: [*const c_void; 10],
        pub set_default_endpoint:
            unsafe extern "system" fn(*mut c_void, PCWSTR, i32) -> windows::core::HRESULT,
    }

    struct PolicyConfigPtr(*mut c_void);

    impl Drop for PolicyConfigPtr {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let vtbl = *(self.0 as *const *const IPolicyConfigVtbl);
                    if !vtbl.is_null() {
                        ((*vtbl).base.Release)(self.0);
                    }
                }
            }
        }
    }

    pub(super) struct ComGuard(bool);

    impl ComGuard {
        pub(super) fn init() -> Result<Self, String> {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if hr.is_ok() {
                Ok(Self(true))
            } else if hr == RPC_E_CHANGED_MODE {
                Ok(Self(false))
            } else {
                Err(format!("CoInitializeEx failed: {hr:?}"))
            }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    fn pwstr_to_string_and_free(ptr: PWSTR) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        let s = unsafe { ptr.to_string() }.ok();
        unsafe {
            CoTaskMemFree(Some(ptr.0 as *const c_void));
        }
        s
    }

    fn get_enumerator() -> Result<IMMDeviceEnumerator, String> {
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
            .map_err(|e| format!("MMDeviceEnumerator failed: {e}"))
    }

    fn read_device_id(dev: &IMMDevice) -> Option<String> {
        let ptr = unsafe { dev.GetId() }.ok()?;
        pwstr_to_string_and_free(ptr)
    }

    fn read_device_friendly_name(dev: &IMMDevice) -> Option<String> {
        let store: IPropertyStore = unsafe { dev.OpenPropertyStore(STGM_READ) }.ok()?;
        let prop = unsafe { store.GetValue(&PKEY_Device_FriendlyName) }.ok()?;
        let ptr = unsafe { PropVariantToStringAlloc(&prop) }.ok()?;
        pwstr_to_string_and_free(ptr)
    }

    fn default_endpoint_volume() -> Result<(IMMDevice, IAudioEndpointVolume), String> {
        let enumerator = get_enumerator()?;
        let device = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }
            .map_err(|e| format!("No default audio output: {e}"))?;
        let volume: IAudioEndpointVolume = unsafe { device.Activate(CLSCTX_ALL, None) }
            .map_err(|e| format!("IAudioEndpointVolume unavailable: {e}"))?;
        Ok((device, volume))
    }

    pub(super) fn read_audio_summary() -> (u32, bool, String) {
        let Ok((device, volume)) = default_endpoint_volume() else {
            return (0, false, String::new());
        };
        let scalar = unsafe { volume.GetMasterVolumeLevelScalar() }
            .unwrap_or(0.0)
            .clamp(0.0, 1.0);
        let pct = (scalar * 100.0).round() as u32;
        let muted = unsafe { volume.GetMute() }
            .map(BOOL::as_bool)
            .unwrap_or(false);
        let name = read_device_friendly_name(&device).unwrap_or_default();
        (pct, muted, name)
    }

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                let _ = unsafe { CloseHandle(self.0) };
            }
        }
    }

    fn process_info_by_pid(pid: u32) -> Option<(String, String)> {
        if pid == 0 {
            return None;
        }
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let _guard = HandleGuard(handle);
        let mut buf = vec![0u16; 512];
        let mut len = buf.len() as u32;
        unsafe {
            QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
        }
        .ok()?;
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        let stem = Path::new(&full)
            .file_stem()
            .and_then(|s| s.to_str())
            .map(|s| s.trim().to_ascii_lowercase())?;
        if stem.is_empty() {
            None
        } else {
            Some((stem, full))
        }
    }

    struct MatchedAudioSession {
        volume: ISimpleAudioVolume,
        is_active: bool,
        peak: f32,
        proc_stem: String,
        full_path: String,
        raw_display: Option<String>,
    }

    fn read_master_peak(device: &IMMDevice) -> f32 {
        let Ok(meter) = (unsafe { device.Activate::<IAudioMeterInformation>(CLSCTX_ALL, None) })
        else {
            return 0.0;
        };
        let raw = unsafe { meter.GetPeakValue() }.unwrap_or(0.0);
        if raw.is_finite() {
            raw.clamp(0.0, 1.0)
        } else {
            0.0
        }
    }

    fn enumerate_all_sessions() -> Vec<MatchedAudioSession> {
        let Ok(enumerator) = get_enumerator() else {
            return Vec::new();
        };
        let Ok(device) = (unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia) })
            .or_else(|_| unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) })
        else {
            return Vec::new();
        };
        let Ok(mgr) = (unsafe { device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) }) else {
            return Vec::new();
        };
        let Ok(sessions) = (unsafe { mgr.GetSessionEnumerator() }) else {
            return Vec::new();
        };
        let count = unsafe { sessions.GetCount() }.unwrap_or(0);
        let self_pid = std::process::id();

        let mut all = Vec::new();
        for i in 0..count {
            let Ok(ctrl): windows::core::Result<IAudioSessionControl> =
                (unsafe { sessions.GetSession(i) })
            else {
                continue;
            };
            let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                continue;
            };
            if unsafe { ctrl2.IsSystemSoundsSession() } == S_OK {
                continue;
            }
            let pid = unsafe { ctrl2.GetProcessId() }.unwrap_or(0);
            if pid == 0 || pid == self_pid {
                continue;
            }
            let Some((proc_stem, full_path)) = process_info_by_pid(pid) else {
                continue;
            };
            let Ok(volume) = ctrl.cast::<ISimpleAudioVolume>() else {
                continue;
            };
            let is_active = unsafe { ctrl.GetState() }
                .is_ok_and(|st| st == AudioSessionStateActive);
            let peak = ctrl
                .cast::<IAudioMeterInformation>()
                .ok()
                .and_then(|m| unsafe { m.GetPeakValue() }.ok())
                .filter(|p| p.is_finite())
                .unwrap_or(0.0)
                .clamp(0.0, 1.0);
            let raw_display = unsafe { ctrl.GetDisplayName() }
                .ok()
                .and_then(pwstr_to_string_and_free);

            all.push(MatchedAudioSession {
                volume,
                is_active,
                peak,
                proc_stem,
                full_path,
                raw_display,
            });
        }
        all
    }

    fn collect_sessions_for_target(
        source_app_id: &str,
        target_process: Option<&str>,
    ) -> Vec<MatchedAudioSession> {
        let all = enumerate_all_sessions();

        if let Some(target) = target_process.map(normalize_process_stem).filter(|s| !s.is_empty()) {
            let matched: Vec<MatchedAudioSession> = all
                .into_iter()
                .filter(|s| s.proc_stem == target)
                .collect();
            return matched;
        }

        if !source_app_id.trim().is_empty() {
            let matched: Vec<MatchedAudioSession> = all
                .iter()
                .filter(|s| aumid_matches_process(source_app_id, &s.proc_stem))
                .map(|s| MatchedAudioSession {
                    volume: s.volume.clone(),
                    is_active: s.is_active,
                    peak: s.peak,
                    proc_stem: s.proc_stem.clone(),
                    full_path: s.full_path.clone(),
                    raw_display: s.raw_display.clone(),
                })
                .collect();
            if !matched.is_empty() {
                return matched;
            }
        }

        if let Some(first_active_stem) = all
            .iter()
            .find(|s| s.is_active)
            .map(|s| s.proc_stem.clone())
        {
            return all
                .into_iter()
                .filter(|s| s.proc_stem == first_active_stem)
                .collect();
        }

        Vec::new()
    }

    fn read_app_audio_summary(
        source_app_id: &str,
        target_process: Option<&str>,
    ) -> Option<(u32, bool, String, String)> {
        let group = collect_sessions_for_target(source_app_id, target_process);
        let primary = group.iter().find(|s| s.is_active).or_else(|| group.first())?;
        let scalar = unsafe { primary.volume.GetMasterVolume() }
            .unwrap_or(1.0)
            .clamp(0.0, 1.0);
        let pct = (scalar * 100.0).round() as u32;
        let muted = unsafe { primary.volume.GetMute() }
            .map(BOOL::as_bool)
            .unwrap_or(false);
        let raw_disp = group
            .iter()
            .find_map(|s| s.raw_display.as_deref().filter(|t| !t.trim().is_empty() && !t.trim().starts_with('@')));
        let friendly = resolve_session_display_name(&primary.proc_stem, raw_disp);
        Some((pct, muted, friendly, primary.proc_stem.clone()))
    }

    fn read_smtc_info() -> (bool, String, String, bool, String) {
        let Ok(op) = GlobalSystemMediaTransportControlsSessionManager::RequestAsync() else {
            return (false, String::new(), String::new(), false, String::new());
        };
        let Ok(manager) = op.get() else {
            return (false, String::new(), String::new(), false, String::new());
        };
        let Ok(session) = manager.GetCurrentSession() else {
            return (false, String::new(), String::new(), false, String::new());
        };

        let source_app_id = session
            .SourceAppUserModelId()
            .map(|h| h.to_string_lossy())
            .unwrap_or_default();

        let is_playing = session
            .GetPlaybackInfo()
            .and_then(|info| info.PlaybackStatus())
            .is_ok_and(|s| s == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing);

        let (title, artist) = session
            .TryGetMediaPropertiesAsync()
            .and_then(|prop_op| prop_op.get())
            .map(|props| {
                let t = props
                    .Title()
                    .map(|h| h.to_string_lossy())
                    .unwrap_or_default();
                let a = props
                    .Artist()
                    .map(|h| h.to_string_lossy())
                    .unwrap_or_default();
                (t, a)
            })
            .unwrap_or_default();

        let has_session = is_playing || !title.trim().is_empty() || !artist.trim().is_empty();
        (has_session, title, artist, is_playing, source_app_id)
    }

    pub fn collect_media_state(target_process: Option<&str>) -> Result<MediaState, String> {
        let _com = ComGuard::init()?;
        let (has_session, title, artist, is_playing, source_app_id) = read_smtc_info();
        let (system_volume, system_muted, output_device) = read_audio_summary();

        let auto_audio = read_app_audio_summary(&source_app_id, None);
        let active_media_process = auto_audio.as_ref().map(|(_, _, _, stem)| stem.clone());

        let selected_audio = if target_process.is_some() {
            read_app_audio_summary(&source_app_id, target_process)
        } else {
            auto_audio
        };

        let (volume, muted, volume_target, is_app_volume) = match selected_audio {
            Some((vol, m, target, _)) => (vol, m, target, true),
            None => (system_volume, system_muted, "Система".to_string(), false),
        };

        Ok(MediaState {
            has_session,
            title,
            artist,
            is_playing,
            volume,
            muted,
            system_volume,
            system_muted,
            volume_target,
            is_app_volume,
            active_media_process,
            output_device,
        })
    }

    pub fn collect_audio_mixer_state() -> Result<AudioMixerState, String> {
        let _com = ComGuard::init()?;
        let (_has, _t, _a, _p, source_app_id) = read_smtc_info();
        let (system_volume, system_muted, _) = read_audio_summary();
        let endpoint_peak = default_endpoint_volume()
            .ok()
            .map(|(dev, _)| read_master_peak(&dev))
            .unwrap_or(0.0);

        let raw_sessions = enumerate_all_sessions();
        let mut grouped: HashMap<String, Vec<MatchedAudioSession>> = HashMap::new();
        for s in raw_sessions {
            grouped.entry(s.proc_stem.clone()).or_default().push(s);
        }

        let mut smtc_match: Option<String> = None;
        let mut first_active: Option<String> = None;
        let mut max_session_peak: f32 = 0.0;
        let mut sessions = Vec::with_capacity(grouped.len());

        for (proc_stem, group) in grouped {
            let any_active = group.iter().any(|s| s.is_active);
            let max_peak = group.iter().map(|s| s.peak).fold(0.0_f32, f32::max);
            if any_active && max_peak > max_session_peak {
                max_session_peak = max_peak;
            }

            if !source_app_id.trim().is_empty()
                && smtc_match.is_none()
                && aumid_matches_process(&source_app_id, &proc_stem)
            {
                smtc_match = Some(proc_stem.clone());
            }
            if any_active && first_active.is_none() {
                first_active = Some(proc_stem.clone());
            }

            let primary = group
                .iter()
                .max_by(|a, b| a.peak.total_cmp(&b.peak))
                .or_else(|| group.iter().find(|s| s.is_active))
                .unwrap_or(&group[0]);
            let scalar = unsafe { primary.volume.GetMasterVolume() }
                .unwrap_or(1.0)
                .clamp(0.0, 1.0);
            let vol = (scalar * 100.0).round() as u8;
            let muted = unsafe { primary.volume.GetMute() }
                .map(BOOL::as_bool)
                .unwrap_or(false);
            let raw_disp = group
                .iter()
                .find_map(|s| s.raw_display.as_deref().filter(|t| !t.trim().is_empty() && !t.trim().starts_with('@')));
            let is_registered_game = group
                .iter()
                .any(|s| crate::games::is_process_registered_game(&proc_stem, Some(&s.full_path)));
            let icon_path = group
                .iter()
                .map(|s| s.full_path.as_str())
                .find(|p| !p.trim().is_empty())
                .unwrap_or("");
            let icon_data_url = get_cached_process_icon(&proc_stem, icon_path);

            sessions.push(AppAudioSession {
                display_name: resolve_session_display_name(&proc_stem, raw_disp),
                process_name: proc_stem,
                volume: vol,
                muted,
                is_active: any_active,
                peak: max_peak,
                is_audible: max_peak > 0.0015,
                is_registered_game,
                icon_data_url,
            });
        }

        let active_media_process = smtc_match.or(first_active);
        sort_app_sessions(&mut sessions, active_media_process.as_deref());
        let master_peak = endpoint_peak.max(max_session_peak).clamp(0.0, 1.0);

        Ok(AudioMixerState {
            master_volume: system_volume.min(100) as u8,
            master_muted: system_muted,
            master_peak,
            active_media_process,
            sessions,
        })
    }

    pub fn apply_app_session_volume(process_name: &str, volume: u8) -> Result<(), String> {
        let _com = ComGuard::init()?;
        let target = normalize_process_stem(process_name);
        if target.is_empty() {
            return Err("Не указан процесс".to_string());
        }
        let clamped = volume.min(100);
        let scalar = (clamped as f32) / 100.0;
        let sessions = enumerate_all_sessions();
        for s in sessions.into_iter().filter(|s| s.proc_stem == target) {
            unsafe { s.volume.SetMasterVolume(scalar, std::ptr::null()) }
                .map_err(|e| format!("SetMasterVolume failed: {e}"))?;
            if clamped > 0 {
                if let Ok(muted) = unsafe { s.volume.GetMute() }
                    && muted.as_bool()
                {
                    let _ = unsafe { s.volume.SetMute(false, std::ptr::null()) };
                }
            }
        }
        Ok(())
    }

    pub fn apply_app_session_mute(process_name: &str, muted: bool) -> Result<(), String> {
        let _com = ComGuard::init()?;
        let target = normalize_process_stem(process_name);
        if target.is_empty() {
            return Err("Не указан процесс".to_string());
        }
        let sessions = enumerate_all_sessions();
        for s in sessions.into_iter().filter(|s| s.proc_stem == target) {
            unsafe { s.volume.SetMute(muted, std::ptr::null()) }
                .map_err(|e| format!("SetMute failed: {e}"))?;
        }
        Ok(())
    }

    pub fn apply_master_mute(muted: bool) -> Result<(), String> {
        let _com = ComGuard::init()?;
        let (_device, volume) = default_endpoint_volume()?;
        unsafe { volume.SetMute(muted, std::ptr::null()) }
            .map_err(|e| format!("SetMute failed: {e}"))?;
        Ok(())
    }

    pub fn apply_island_volume(level: u32, force_system: bool) -> Result<u32, String> {
        let _com = ComGuard::init()?;
        let clamped = level.min(100);
        if !force_system {
            let (_has, _t, _a, _p, source_app_id) = read_smtc_info();
            let group = collect_sessions_for_target(&source_app_id, None);
            if !group.is_empty() {
                let scalar = (clamped as f32) / 100.0;
                for s in &group {
                    let _ = unsafe { s.volume.SetMasterVolume(scalar, std::ptr::null()) };
                    if clamped > 0 {
                        if let Ok(muted) = unsafe { s.volume.GetMute() }
                            && muted.as_bool()
                        {
                            let _ = unsafe { s.volume.SetMute(false, std::ptr::null()) };
                        }
                    }
                }
                return Ok(clamped);
            }
        }
        apply_system_volume(clamped)
    }

    pub fn flip_island_mute(force_system: bool) -> Result<bool, String> {
        let _com = ComGuard::init()?;
        if !force_system {
            let (_has, _t, _a, _p, source_app_id) = read_smtc_info();
            let group = collect_sessions_for_target(&source_app_id, None);
            if !group.is_empty() {
                let primary = group.iter().find(|s| s.is_active).or_else(|| group.first()).unwrap();
                let next = !unsafe { primary.volume.GetMute() }
                    .map(BOOL::as_bool)
                    .unwrap_or(false);
                for s in &group {
                    let _ = unsafe { s.volume.SetMute(next, std::ptr::null()) };
                }
                return Ok(next);
            }
        }
        flip_system_mute()
    }

    pub fn run_media_control(action: &str) -> Result<(), String> {
        let _com = ComGuard::init()?;
        let manager = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
            .map_err(|e| e.to_string())?
            .get()
            .map_err(|e| e.to_string())?;
        let Ok(session) = manager.GetCurrentSession() else {
            return Ok(());
        };

        let op = match action {
            "play_pause" => session.TryTogglePlayPauseAsync(),
            "next" => session.TrySkipNextAsync(),
            "prev" => session.TrySkipPreviousAsync(),
            other => return Err(format!("Unknown media action: {other}")),
        }
        .map_err(|e| e.to_string())?;

        let _ = op.get().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn apply_system_volume(level: u32) -> Result<u32, String> {
        let _com = ComGuard::init()?;
        let clamped = level.min(100);
        let (_device, volume) = default_endpoint_volume()?;
        let scalar = (clamped as f32) / 100.0;
        unsafe { volume.SetMasterVolumeLevelScalar(scalar, std::ptr::null()) }
            .map_err(|e| format!("SetMasterVolumeLevelScalar failed: {e}"))?;
        if clamped > 0 {
            if let Ok(muted) = unsafe { volume.GetMute() } {
                if muted.as_bool() {
                    let _ = unsafe { volume.SetMute(false, std::ptr::null()) };
                }
            }
        }
        Ok(clamped)
    }

    pub fn flip_system_mute() -> Result<bool, String> {
        let _com = ComGuard::init()?;
        let (_device, volume) = default_endpoint_volume()?;
        let next = !unsafe { volume.GetMute() }
            .map(BOOL::as_bool)
            .unwrap_or(false);
        unsafe { volume.SetMute(next, std::ptr::null()) }
            .map_err(|e| format!("SetMute failed: {e}"))?;
        Ok(next)
    }

    pub fn collect_audio_outputs() -> Result<Vec<AudioOutputDevice>, String> {
        let _com = ComGuard::init()?;
        let enumerator = get_enumerator()?;
        let default_id = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }
            .ok()
            .and_then(|d| read_device_id(&d))
            .unwrap_or_default();

        let collection = unsafe { enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) }
            .map_err(|e| format!("EnumAudioEndpoints failed: {e}"))?;
        let count = unsafe { collection.GetCount() }.unwrap_or(0);

        let mut list = Vec::with_capacity(count as usize);
        for i in 0..count {
            let Ok(dev) = (unsafe { collection.Item(i) }) else {
                continue;
            };
            let Some(id) = read_device_id(&dev) else {
                continue;
            };
            let name = read_device_friendly_name(&dev).unwrap_or_else(|| id.clone());
            let is_default = !default_id.is_empty() && id == default_id;
            list.push(AudioOutputDevice {
                id,
                name,
                is_default,
            });
        }
        Ok(list)
    }

    pub fn switch_audio_output(device_id: &str) -> Result<(), String> {
        let trimmed = device_id.trim();
        if trimmed.is_empty() {
            return Err("Empty audio device id".to_string());
        }
        let _com = ComGuard::init()?;

        let unknown: IUnknown = unsafe { CoCreateInstance(&CLSID_POLICY_CONFIG, None, CLSCTX_ALL) }
            .map_err(|e| format!("IPolicyConfig unavailable: {e}"))?;

        let mut raw_ptr: *mut c_void = std::ptr::null_mut();
        let qi_hr = unsafe {
            (Interface::vtable(&unknown).QueryInterface)(
                unknown.as_raw(),
                &IID_IPOLICY_CONFIG,
                &mut raw_ptr,
            )
        };
        if qi_hr.is_err() || raw_ptr.is_null() {
            return Err(format!("IPolicyConfig QueryInterface failed: {qi_hr:?}"));
        }

        let guard = PolicyConfigPtr(raw_ptr);
        let vtbl = unsafe { *(guard.0 as *const *const IPolicyConfigVtbl) };
        if vtbl.is_null() {
            return Err("IPolicyConfig vtable is null".to_string());
        }

        let wide_id = HSTRING::from(trimmed);
        let id_pcwstr = PCWSTR(wide_id.as_ptr());

        for role in [eConsole.0, eMultimedia.0] {
            let hr = unsafe { ((*vtbl).set_default_endpoint)(guard.0, id_pcwstr, role) };
            if hr.is_err() {
                return Err(format!("SetDefaultEndpoint({role}) failed: {hr:?}"));
            }
        }
        let _ = unsafe { ((*vtbl).set_default_endpoint)(guard.0, id_pcwstr, eCommunications.0) };
        Ok(())
    }
}

#[cfg(not(windows))]
mod win_impl {
    use super::{AudioMixerState, AudioOutputDevice, MediaState};

    pub fn collect_media_state(_target_process: Option<&str>) -> Result<MediaState, String> {
        Ok(MediaState {
            has_session: false,
            title: String::new(),
            artist: String::new(),
            is_playing: false,
            volume: 0,
            muted: false,
            system_volume: 0,
            system_muted: false,
            volume_target: "Система".to_string(),
            is_app_volume: false,
            active_media_process: None,
            output_device: String::new(),
        })
    }

    pub fn collect_audio_mixer_state() -> Result<AudioMixerState, String> {
        Ok(AudioMixerState {
            master_volume: 0,
            master_muted: false,
            master_peak: 0.0,
            active_media_process: None,
            sessions: Vec::new(),
        })
    }

    pub fn apply_app_session_volume(_process_name: &str, _volume: u8) -> Result<(), String> {
        Ok(())
    }

    pub fn apply_app_session_mute(_process_name: &str, _muted: bool) -> Result<(), String> {
        Ok(())
    }

    pub fn apply_master_mute(_muted: bool) -> Result<(), String> {
        Ok(())
    }

    pub fn run_media_control(_action: &str) -> Result<(), String> {
        Ok(())
    }

    pub fn apply_system_volume(level: u32) -> Result<u32, String> {
        Ok(level.min(100))
    }

    pub fn flip_system_mute() -> Result<bool, String> {
        Ok(false)
    }

    pub fn apply_island_volume(level: u32, _force_system: bool) -> Result<u32, String> {
        Ok(level.min(100))
    }

    pub fn flip_island_mute(_force_system: bool) -> Result<bool, String> {
        Ok(false)
    }

    pub fn collect_audio_outputs() -> Result<Vec<AudioOutputDevice>, String> {
        Ok(Vec::new())
    }

    pub fn switch_audio_output(_device_id: &str) -> Result<(), String> {
        Err("Only supported on Windows".to_string())
    }
}

#[tauri::command]
pub async fn get_media_state(target_process: Option<String>) -> Result<MediaState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        win_impl::collect_media_state(target_process.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_audio_sessions() -> Result<AudioMixerState, String> {
    tauri::async_runtime::spawn_blocking(win_impl::collect_audio_mixer_state)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_app_session_volume(process_name: String, volume: u8) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        win_impl::apply_app_session_volume(&process_name, volume)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_app_session_mute(process_name: String, muted: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        win_impl::apply_app_session_mute(&process_name, muted)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_master_volume(volume: u8) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        win_impl::apply_system_volume(u32::from(volume)).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_master_mute(muted: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || win_impl::apply_master_mute(muted))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn media_control(action: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || win_impl::run_media_control(&action))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_system_volume(level: u32) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || win_impl::apply_system_volume(level))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn toggle_system_mute() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(win_impl::flip_system_mute)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_island_volume(level: u32, force_system: Option<bool>) -> Result<u32, String> {
    let force = force_system.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || win_impl::apply_island_volume(level, force))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn toggle_island_mute(force_system: Option<bool>) -> Result<bool, String> {
    let force = force_system.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || win_impl::flip_island_mute(force))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_audio_outputs() -> Result<Vec<AudioOutputDevice>, String> {
    tauri::async_runtime::spawn_blocking(win_impl::collect_audio_outputs)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_audio_output(device_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || win_impl::switch_audio_output(&device_id))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(all(test, windows))]
mod tests {
    use super::win_impl::{read_audio_summary, ComGuard, IPolicyConfigVtbl};

    #[test]
    fn policy_config_vtable_slot_13_matches() {
        assert_eq!(
            std::mem::offset_of!(IPolicyConfigVtbl, set_default_endpoint),
            13 * std::mem::size_of::<usize>()
        );
    }

    #[test]
    fn audio_summary_does_not_panic() {
        let _com = ComGuard::init().expect("COM init");
        let (vol, _muted, _name) = read_audio_summary();
        assert!(vol <= 100);
    }

    #[test]
    fn matches_smtc_aumid_to_process_names() {
        assert!(super::aumid_matches_process(
            "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify",
            "Spotify"
        ));
        assert!(super::aumid_matches_process("MSEdge", "msedge"));
        assert!(super::aumid_matches_process("Chrome", "chrome"));
        assert!(super::aumid_matches_process("308046B0AF4A39CB", "firefox"));
        assert!(super::aumid_matches_process("Yandex.Browser.ABC", "browser"));
        assert!(!super::aumid_matches_process("Spotify.exe", "chrome"));
    }

    #[test]
    fn resolves_names_and_sorts_audio_sessions() {
        assert_eq!(super::resolve_session_display_name("brave.exe", None), "Brave");
        assert_eq!(
            super::resolve_session_display_name("player", Some("@%SystemRoot%\\System32\\AudioSes.dll,-1")),
            "Player"
        );
        assert_eq!(
            super::resolve_session_display_name("custom_app", Some("My Player")),
            "My Player"
        );

        let mut list = vec![
            super::AppAudioSession {
                process_name: "discord".into(),
                display_name: "Discord".into(),
                volume: 80,
                muted: false,
                is_active: false,
                peak: 0.0,
                is_audible: false,
                is_registered_game: false,
                icon_data_url: None,
            },
            super::AppAudioSession {
                process_name: "chrome".into(),
                display_name: "Chrome".into(),
                volume: 100,
                muted: false,
                is_active: true,
                peak: 0.25,
                is_audible: true,
                is_registered_game: false,
                icon_data_url: None,
            },
            super::AppAudioSession {
                process_name: "spotify".into(),
                display_name: "Spotify".into(),
                volume: 65,
                muted: false,
                is_active: true,
                peak: 0.0,
                is_audible: false,
                is_registered_game: false,
                icon_data_url: None,
            },
        ];
        super::sort_app_sessions(&mut list, Some("spotify"));
        assert_eq!(list[0].process_name, "chrome");
        assert_eq!(list[1].process_name, "spotify");
        assert_eq!(list[2].process_name, "discord");
    }
}
