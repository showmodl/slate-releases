use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Emitter;

const POLLER_ACTIVE_INTERVAL: Duration = Duration::from_millis(650);
const CACHE_MAX_AGE: Duration = Duration::from_millis(1400);

static MAIN_VISIBLE: AtomicBool = AtomicBool::new(false);
static MAIN_SHOW_SEQ: AtomicU64 = AtomicU64::new(0);
static ISLAND_VISIBLE: AtomicBool = AtomicBool::new(false);
static POLLER_STARTED: AtomicBool = AtomicBool::new(false);

struct PollerWake {
    generation: Mutex<u64>,
    cvar: Condvar,
}

static POLLER_WAKE: OnceLock<PollerWake> = OnceLock::new();

fn poller_wake() -> &'static PollerWake {
    POLLER_WAKE.get_or_init(|| PollerWake {
        generation: Mutex::new(0),
        cvar: Condvar::new(),
    })
}

pub fn is_main_window_visible() -> bool {
    MAIN_VISIBLE.load(Ordering::SeqCst)
}

pub fn is_island_window_visible() -> bool {
    ISLAND_VISIBLE.load(Ordering::SeqCst)
}

pub fn is_any_audio_ui_visible() -> bool {
    is_main_window_visible() || is_island_window_visible()
}

pub fn wake_audio_poller() {
    let wake = poller_wake();
    if let Ok(mut g) = wake.generation.lock() {
        *g = g.wrapping_add(1);
    }
    wake.cvar.notify_all();
}

pub fn set_main_visible_flag(visible: bool) {
    let wake = poller_wake();
    if let Ok(mut g) = wake.generation.lock() {
        MAIN_VISIBLE.store(visible, Ordering::SeqCst);
        if visible {
            MAIN_SHOW_SEQ.fetch_add(1, Ordering::SeqCst);
        }
        *g = g.wrapping_add(1);
    } else {
        MAIN_VISIBLE.store(visible, Ordering::SeqCst);
        if visible {
            MAIN_SHOW_SEQ.fetch_add(1, Ordering::SeqCst);
        }
    }
    if !visible && !is_any_audio_ui_visible() {
        invalidate_audio_cache();
    }
    wake.cvar.notify_all();
}

pub fn set_island_visible_flag(visible: bool) {
    let wake = poller_wake();
    if let Ok(mut g) = wake.generation.lock() {
        ISLAND_VISIBLE.store(visible, Ordering::SeqCst);
        *g = g.wrapping_add(1);
    } else {
        ISLAND_VISIBLE.store(visible, Ordering::SeqCst);
    }
    if !visible && !is_any_audio_ui_visible() {
        invalidate_audio_cache();
    }
    wake.cvar.notify_all();
}

pub fn should_skip_audio_pid(pid: u32, self_pid: u32) -> bool {
    pid == 0 || pid == self_pid
}

fn normalize_exe_path(path: &str) -> String {
    path.trim().replace('/', "\\").to_ascii_lowercase()
}

fn current_exe_normalized() -> Option<&'static str> {
    static CURRENT_EXE: OnceLock<Option<String>> = OnceLock::new();
    CURRENT_EXE
        .get_or_init(|| {
            std::env::current_exe()
                .ok()
                .and_then(|p| p.to_str().map(normalize_exe_path))
                .filter(|s| !s.is_empty())
        })
        .as_deref()
}

#[derive(Clone)]
struct CachedAudioSnapshot {
    mixer: AudioMixerState,
    media_default: MediaState,
    media_sessions: Vec<MediaSessionInfo>,
    updated_at: Instant,
}

static AUDIO_CACHE: OnceLock<Mutex<Option<CachedAudioSnapshot>>> = OnceLock::new();

fn audio_cache_slot() -> &'static Mutex<Option<CachedAudioSnapshot>> {
    AUDIO_CACHE.get_or_init(|| Mutex::new(None))
}

fn invalidate_audio_cache() {
    if let Ok(mut guard) = audio_cache_slot().lock() {
        *guard = None;
    }
}

fn store_audio_cache(
    mixer: AudioMixerState,
    media_default: MediaState,
    media_sessions: Vec<MediaSessionInfo>,
) {
    if let Ok(mut guard) = audio_cache_slot().lock() {
        *guard = Some(CachedAudioSnapshot {
            mixer,
            media_default,
            media_sessions,
            updated_at: Instant::now(),
        });
    }
}

fn read_fresh_audio_cache(max_age: Duration) -> Option<CachedAudioSnapshot> {
    let guard = audio_cache_slot().lock().ok()?;
    let snap = guard.as_ref()?;
    if snap.updated_at.elapsed() <= max_age {
        Some(snap.clone())
    } else {
        None
    }
}

fn after_audio_mutation() {
    invalidate_audio_cache();
    if is_any_audio_ui_visible() {
        wake_audio_poller();
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedAudioPayload {
    pub media: MediaState,
    pub mixer: AudioMixerState,
    pub media_sessions: Vec<MediaSessionInfo>,
}

pub fn get_cached_unified_payload() -> Option<UnifiedAudioPayload> {
    let guard = audio_cache_slot().lock().ok()?;
    let snap = guard.as_ref()?;
    Some(UnifiedAudioPayload {
        media: snap.media_default.clone(),
        mixer: snap.mixer.clone(),
        media_sessions: snap.media_sessions.clone(),
    })
}

fn quantize_peak(peak: f32, steps: f32) -> u8 {
    if !peak.is_finite() {
        return 0;
    }
    (peak.clamp(0.0, 1.0) * steps).round() as u8
}

pub fn audio_snapshot_changed(
    prev: Option<&UnifiedAudioPayload>,
    next: &UnifiedAudioPayload,
) -> bool {
    let Some(p) = prev else {
        return true;
    };
    if p.media != next.media || p.media_sessions != next.media_sessions {
        return true;
    }
    if p.mixer.master_volume != next.mixer.master_volume
        || p.mixer.master_muted != next.mixer.master_muted
        || p.mixer.active_media_process != next.mixer.active_media_process
        || quantize_peak(p.mixer.master_peak, 50.0) != quantize_peak(next.mixer.master_peak, 50.0)
        || p.mixer.sessions.len() != next.mixer.sessions.len()
    {
        return true;
    }
    for (a, b) in p.mixer.sessions.iter().zip(next.mixer.sessions.iter()) {
        if a.process_name != b.process_name
            || a.display_name != b.display_name
            || a.volume != b.volume
            || a.muted != b.muted
            || a.is_active != b.is_active
            || a.is_state_active != b.is_state_active
            || a.is_audible != b.is_audible
            || a.is_registered_game != b.is_registered_game
            || a.has_media_session != b.has_media_session
            || a.media_session_id != b.media_session_id
            || a.media_is_playing != b.media_is_playing
            || a.media_title != b.media_title
            || a.media_artist != b.media_artist
            || quantize_peak(a.peak, 25.0) != quantize_peak(b.peak, 25.0)
        {
            return true;
        }
    }
    false
}

pub fn start_audio_poller(app: tauri::AppHandle) {
    if POLLER_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("slate-audio-poller".to_string())
        .spawn(move || {
            let wake = poller_wake();
            let mut seen_gen = 0_u64;
            let mut last_main_show_seq = MAIN_SHOW_SEQ.load(Ordering::SeqCst);
            let mut last_emitted_main: Option<UnifiedAudioPayload> = None;
            let mut last_emitted_island: Option<UnifiedAudioPayload> = None;
            let mut was_main_vis = false;
            let mut was_island_vis = false;
            loop {
                if !is_any_audio_ui_visible() {
                    invalidate_audio_cache();
                    last_emitted_main = None;
                    last_emitted_island = None;
                    was_main_vis = false;
                    was_island_vis = false;
                    let mut guard = match wake.generation.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    while !is_any_audio_ui_visible() {
                        guard = match wake.cvar.wait(guard) {
                            Ok(g) => g,
                            Err(p) => p.into_inner(),
                        };
                    }
                    seen_gen = *guard;
                    drop(guard);
                }

                // All COM/WinRT objects are created and dropped inside collect_unified_snapshot()
                // so zero audio handles remain open when sleeping in tray.
                if let Ok((mixer, media_default, media_sessions)) =
                    win_impl::collect_unified_snapshot()
                {
                    if is_any_audio_ui_visible() {
                        let payload = UnifiedAudioPayload {
                            media: media_default.clone(),
                            mixer: mixer.clone(),
                            media_sessions: media_sessions.clone(),
                        };
                        store_audio_cache(mixer, media_default, media_sessions);

                        let main_show_seq = MAIN_SHOW_SEQ.load(Ordering::SeqCst);
                        if main_show_seq != last_main_show_seq {
                            last_emitted_main = None;
                            last_main_show_seq = main_show_seq;
                        }
                        let main_vis =
                            is_main_window_visible() && !crate::power_mem::is_main_suspended();
                        if !main_vis {
                            last_emitted_main = None;
                        } else if !was_main_vis
                            || audio_snapshot_changed(last_emitted_main.as_ref(), &payload)
                        {
                            let _ = app.emit_to("main", "slate:audio-media-updated", &payload);
                            last_emitted_main = Some(payload.clone());
                        }
                        was_main_vis = main_vis;

                        let island_vis = is_island_window_visible();
                        if !island_vis {
                            last_emitted_island = None;
                        } else if !was_island_vis
                            || audio_snapshot_changed(last_emitted_island.as_ref(), &payload)
                        {
                            let _ =
                                app.emit_to("dynamic_island", "slate:audio-media-updated", &payload);
                            last_emitted_island = Some(payload);
                        }
                        was_island_vis = island_vis;
                    } else {
                        invalidate_audio_cache();
                    }
                }

                let guard = match wake.generation.lock() {
                    Ok(g) => g,
                    Err(p) => p.into_inner(),
                };
                if !is_any_audio_ui_visible() {
                    drop(guard);
                    continue;
                }
                if *guard == seen_gen {
                    let (next_guard, _) = match wake.cvar.wait_timeout(guard, POLLER_ACTIVE_INTERVAL)
                    {
                        Ok(res) => res,
                        Err(p) => p.into_inner(),
                    };
                    seen_gen = *next_guard;
                } else {
                    seen_gen = *guard;
                }
            }
        });
}

fn pick_smtc_summary(
    sessions: &[MediaSessionInfo],
    current_id: Option<&str>,
) -> (bool, String, String, bool, String) {
    let chosen = sessions
        .iter()
        .find(|s| s.is_playing)
        .or_else(|| current_id.and_then(|cid| sessions.iter().find(|s| s.session_id == cid)))
        .or_else(|| sessions.iter().find(|s| !s.title.trim().is_empty()))
        .or_else(|| sessions.first());
    let Some(s) = chosen else {
        return (false, String::new(), String::new(), false, String::new());
    };
    let has_session = s.is_playing || !s.title.trim().is_empty() || !s.artist.trim().is_empty();
    (
        has_session,
        s.title.clone(),
        s.artist.clone(),
        s.is_playing,
        s.session_id.clone(),
    )
}

#[tauri::command]
pub fn get_main_sleep_state() -> bool {
    !is_main_window_visible()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSessionInfo {
    pub session_id: String,
    pub app_key: String,
    pub is_playing: bool,
    pub playback_status: String,
    pub title: String,
    pub artist: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppAudioSession {
    pub process_name: String,
    pub display_name: String,
    pub volume: u8,
    pub muted: bool,
    pub is_active: bool,
    pub is_state_active: bool,
    pub peak: f32,
    pub is_audible: bool,
    pub is_registered_game: bool,
    pub icon_data_url: Option<String>,
    pub has_media_session: bool,
    pub media_session_id: Option<String>,
    pub media_is_playing: bool,
    pub media_title: Option<String>,
    pub media_artist: Option<String>,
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

pub fn derive_app_key_from_aumid(aumid: &str) -> String {
    let norm = aumid.trim().trim_matches('"').trim().to_ascii_lowercase();
    if norm.is_empty() {
        return String::new();
    }

    if norm.contains("yandex") {
        return if norm.contains("music") {
            "yandexmusic".to_string()
        } else {
            "browser".to_string()
        };
    }
    if norm.contains("operagx") {
        return "opera".to_string();
    }
    if norm.contains("opera") {
        return "opera".to_string();
    }
    if norm.contains("msedge") || norm.contains("microsoftedge") || norm.contains("microsoft.edge") {
        return "msedge".to_string();
    }
    if norm.contains("308046b0af4a39cb") || norm.contains("firefox") {
        return "firefox".to_string();
    }
    if norm.contains("brave") {
        return "brave".to_string();
    }
    if norm.contains("vivaldi") {
        return "vivaldi".to_string();
    }
    if norm.contains("chrome") {
        return "chrome".to_string();
    }
    if norm.contains("spotify") {
        return "spotify".to_string();
    }
    if norm.contains("telegram") {
        return "telegram".to_string();
    }
    if norm.contains("discord") {
        return "discord".to_string();
    }
    if norm.contains("applemusic") {
        return "applemusic".to_string();
    }
    if norm.contains("itunes") {
        return "itunes".to_string();
    }
    if norm.contains("zunemusic") {
        return "microsoft.media.player".to_string();
    }
    if norm.contains("foobar") {
        return "foobar2000".to_string();
    }
    if norm.contains("aimp") {
        return "aimp".to_string();
    }
    if norm.contains("vlc") {
        return "vlc".to_string();
    }

    // Generic UWP/MSIX package AUMID: Publisher.AppName_hash!App
    if let Some((pkg_family, tail)) = norm.split_once('!') {
        let tail_clean = tail.trim().strip_suffix(".exe").unwrap_or(tail.trim());
        if !tail_clean.is_empty() && tail_clean != "app" && tail_clean != "store" && !tail_clean.contains('.') {
            return tail_clean.to_string();
        }
        let pkg_name = pkg_family.split('_').next().unwrap_or(pkg_family);
        let candidate = pkg_name.rsplit('.').next().unwrap_or(pkg_name).trim();
        if !candidate.is_empty() {
            return candidate.to_string();
        }
    }

    // Win32 exe path or direct filename
    let base = norm.rsplit(['\\', '/']).next().unwrap_or(&norm);
    base.strip_suffix(".exe").unwrap_or(base).trim().to_string()
}

pub fn match_gsmtc_to_audio_app(aumid: &str, proc_name: &str) -> bool {
    let norm_aumid = aumid.trim().trim_matches('"').trim().to_ascii_lowercase();
    let proc_base = proc_name
        .trim()
        .trim_matches('"')
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(proc_name.trim())
        .trim()
        .to_ascii_lowercase();
    let norm_proc = proc_base.strip_suffix(".exe").unwrap_or(&proc_base).trim();
    if norm_aumid.is_empty() || norm_proc.is_empty() {
        return false;
    }

    if derive_app_key_from_aumid(&norm_aumid) == norm_proc {
        return true;
    }

    for seg in norm_aumid.split(['\\', '/', '!']) {
        let seg_stem = seg.trim().strip_suffix(".exe").unwrap_or(seg.trim());
        if !seg_stem.is_empty() && seg_stem == norm_proc {
            return true;
        }
    }

    const ALIASES: &[(&[&str], &[&str])] = &[
        (&["spotify"], &["spotify"]),
        (&["msedge", "microsoftedge", "microsoft.edge"], &["msedge"]),
        (&["chrome"], &["chrome"]),
        (&["firefox", "308046b0af4a39cb"], &["firefox"]),
        (&["yandex"], &["browser", "yandex", "yandexmusic"]),
        (&["telegram"], &["telegram"]),
        (&["discord"], &["discord"]),
        (&["vlc"], &["vlc"]),
        (&["opera", "operagx"], &["opera", "operagx"]),
        (&["brave"], &["brave"]),
        (&["vivaldi"], &["vivaldi"]),
        (&["aimp"], &["aimp"]),
        (&["foobar"], &["foobar2000"]),
        (&["itunes", "applemusic"], &["itunes", "applemusic"]),
        (&["zunemusic"], &["microsoft.media.player", "music.ui"]),
    ];

    for (aumid_keys, proc_keys) in ALIASES {
        if aumid_keys.iter().any(|k| norm_aumid.contains(k))
            && proc_keys.iter().any(|p| norm_proc == *p)
        {
            return true;
        }
    }

    if norm_proc.len() >= 3
        && norm_aumid
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|tok| tok == norm_proc)
    {
        return true;
    }
    false
}

#[cfg(test)]
pub fn aumid_matches_process(aumid: &str, proc_stem: &str) -> bool {
    match_gsmtc_to_audio_app(aumid, proc_stem)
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
        derive_app_key_from_aumid, match_gsmtc_to_audio_app, normalize_process_stem,
        resolve_session_display_name, sort_app_sessions, AppAudioSession, AudioMixerState,
        AudioOutputDevice, MediaSessionInfo, MediaState,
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
        let mut buf = vec![0u16; 1024];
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
        let self_exe = super::current_exe_normalized();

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
            if super::should_skip_audio_pid(pid, self_pid) {
                continue;
            }
            let Some((proc_stem, full_path)) = process_info_by_pid(pid) else {
                continue;
            };
            if let Some(own_exe) = self_exe
                && !full_path.is_empty()
                && super::normalize_exe_path(&full_path) == own_exe
            {
                continue;
            }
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
                .filter(|s| match_gsmtc_to_audio_app(source_app_id, &s.proc_stem))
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

    fn read_single_gsmtc_session(
        session: &windows::Media::Control::GlobalSystemMediaTransportControlsSession,
    ) -> Option<MediaSessionInfo> {
        let session_id = session.SourceAppUserModelId().ok()?.to_string_lossy();
        if session_id.trim().is_empty() {
            return None;
        }
        let (playback_status, is_playing) = match session
            .GetPlaybackInfo()
            .ok()
            .and_then(|info| info.PlaybackStatus().ok())
        {
            Some(GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing) => {
                ("playing", true)
            }
            Some(GlobalSystemMediaTransportControlsSessionPlaybackStatus::Paused) => {
                ("paused", false)
            }
            Some(GlobalSystemMediaTransportControlsSessionPlaybackStatus::Stopped) => {
                ("stopped", false)
            }
            _ => ("other", false),
        };

        let (title, artist) = session
            .TryGetMediaPropertiesAsync()
            .ok()
            .and_then(|prop_op| prop_op.get().ok())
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

        Some(MediaSessionInfo {
            app_key: derive_app_key_from_aumid(&session_id),
            session_id,
            is_playing,
            playback_status: playback_status.to_string(),
            title,
            artist,
        })
    }

    fn read_all_gsmtc_sessions() -> (Vec<MediaSessionInfo>, Option<String>) {
        let Ok(op) = GlobalSystemMediaTransportControlsSessionManager::RequestAsync() else {
            return (Vec::new(), None);
        };
        let Ok(manager) = op.get() else {
            return (Vec::new(), None);
        };
        let current_id = manager
            .GetCurrentSession()
            .ok()
            .and_then(|s| s.SourceAppUserModelId().ok())
            .map(|h| h.to_string_lossy());

        let mut list = Vec::new();
        if let Ok(sessions_vec) = manager.GetSessions() {
            let count = sessions_vec.Size().unwrap_or(0);
            for i in 0..count {
                let Ok(session) = sessions_vec.GetAt(i) else {
                    continue;
                };
                if let Some(info) = read_single_gsmtc_session(&session) {
                    list.push(info);
                }
            }
        }

        if list.is_empty() {
            if let Ok(current) = manager.GetCurrentSession() {
                if let Some(info) = read_single_gsmtc_session(&current) {
                    list.push(info);
                }
            }
        }

        list.sort_by(|a, b| {
            let a_cur = current_id.as_deref() == Some(a.session_id.as_str());
            let b_cur = current_id.as_deref() == Some(b.session_id.as_str());
            b.is_playing
                .cmp(&a.is_playing)
                .then_with(|| b_cur.cmp(&a_cur))
                .then_with(|| (!b.title.trim().is_empty()).cmp(&(!a.title.trim().is_empty())))
        });

        (list, current_id)
    }

    pub fn collect_media_sessions() -> Result<Vec<MediaSessionInfo>, String> {
        let _com = ComGuard::init()?;
        let (list, _) = read_all_gsmtc_sessions();
        Ok(list)
    }

    fn read_smtc_info() -> (bool, String, String, bool, String) {
        let (sessions, current_id) = read_all_gsmtc_sessions();
        let chosen = sessions
            .iter()
            .find(|s| s.is_playing)
            .or_else(|| {
                current_id
                    .as_deref()
                    .and_then(|cid| sessions.iter().find(|s| s.session_id == cid))
            })
            .or_else(|| sessions.iter().find(|s| !s.title.trim().is_empty()))
            .or_else(|| sessions.first());
        let Some(s) = chosen else {
            return (false, String::new(), String::new(), false, String::new());
        };
        let has_session =
            s.is_playing || !s.title.trim().is_empty() || !s.artist.trim().is_empty();
        (
            has_session,
            s.title.clone(),
            s.artist.clone(),
            s.is_playing,
            s.session_id.clone(),
        )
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

    pub fn collect_unified_snapshot(
    ) -> Result<(AudioMixerState, MediaState, Vec<MediaSessionInfo>), String> {
        let _com = ComGuard::init()?;
        let (gsmtc_sessions, current_id) = read_all_gsmtc_sessions();
        let (has_session, title, artist, is_playing, _source_app_id) =
            super::pick_smtc_summary(&gsmtc_sessions, current_id.as_deref());
        let (system_volume, system_muted, output_device) = read_audio_summary();
        let endpoint_peak = default_endpoint_volume()
            .ok()
            .map(|(dev, _)| read_master_peak(&dev))
            .unwrap_or(0.0);

        let raw_sessions = enumerate_all_sessions();
        let mut grouped: HashMap<String, Vec<MatchedAudioSession>> = HashMap::new();
        for s in raw_sessions {
            grouped.entry(s.proc_stem.clone()).or_default().push(s);
        }

        let mut playing_media_match: Option<String> = None;
        let mut any_media_match: Option<String> = None;
        let mut first_active: Option<String> = None;
        let mut max_session_peak: f32 = 0.0;
        let mut sessions = Vec::with_capacity(grouped.len());

        for (proc_stem, group) in grouped {
            let any_active = group.iter().any(|s| s.is_active);
            let max_peak = group.iter().map(|s| s.peak).fold(0.0_f32, f32::max);
            if any_active && max_peak > max_session_peak {
                max_session_peak = max_peak;
            }

            let matched_media = gsmtc_sessions
                .iter()
                .find(|ms| match_gsmtc_to_audio_app(&ms.session_id, &proc_stem));
            if let Some(ms) = matched_media {
                if ms.is_playing && playing_media_match.is_none() {
                    playing_media_match = Some(proc_stem.clone());
                }
                if any_media_match.is_none() {
                    any_media_match = Some(proc_stem.clone());
                }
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
            let raw_disp = group.iter().find_map(|s| {
                s.raw_display
                    .as_deref()
                    .filter(|t| !t.trim().is_empty() && !t.trim().starts_with('@'))
            });
            let is_registered_game = group.iter().any(|s| {
                let full_opt = (!s.full_path.trim().is_empty()).then_some(s.full_path.as_str());
                crate::games::is_process_registered_game(&proc_stem, full_opt)
            });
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
                is_state_active: any_active,
                peak: max_peak,
                is_audible: max_peak > 0.0015,
                is_registered_game,
                icon_data_url,
                has_media_session: matched_media.is_some(),
                media_session_id: matched_media.map(|m| m.session_id.clone()),
                media_is_playing: matched_media.is_some_and(|m| m.is_playing),
                media_title: matched_media
                    .map(|m| m.title.trim().to_string())
                    .filter(|s| !s.is_empty()),
                media_artist: matched_media
                    .map(|m| m.artist.trim().to_string())
                    .filter(|s| !s.is_empty()),
            });
        }

        let active_media_process = playing_media_match.or(any_media_match).or(first_active);
        sort_app_sessions(&mut sessions, active_media_process.as_deref());
        let master_peak = endpoint_peak.max(max_session_peak).clamp(0.0, 1.0);

        let (volume, muted, volume_target, is_app_volume) = active_media_process
            .as_deref()
            .and_then(|proc_name| sessions.iter().find(|s| s.process_name == proc_name))
            .map(|s| (u32::from(s.volume), s.muted, s.display_name.clone(), true))
            .unwrap_or_else(|| (system_volume, system_muted, "Система".to_string(), false));

        let mixer = AudioMixerState {
            master_volume: system_volume.min(100) as u8,
            master_muted: system_muted,
            master_peak,
            active_media_process: active_media_process.clone(),
            sessions,
        };
        let media_default = MediaState {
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
        };

        Ok((mixer, media_default, gsmtc_sessions))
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
            unsafe { s.volume.SetMasterVolume(scalar, std::ptr::null()) }.map_err(|e| {
                let msg = format!(
                    "SetMasterVolume failed: {}",
                    crate::diagnostics::format_hresult_code(e.code().0)
                );
                crate::diagnostics::record_error("audio", &msg);
                msg
            })?;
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
            unsafe { s.volume.SetMute(muted, std::ptr::null()) }.map_err(|e| {
                let msg = format!(
                    "SetMute(app) failed: {}",
                    crate::diagnostics::format_hresult_code(e.code().0)
                );
                crate::diagnostics::record_error("audio", &msg);
                msg
            })?;
        }
        Ok(())
    }

    pub fn apply_master_mute(muted: bool) -> Result<(), String> {
        let _com = ComGuard::init()?;
        let (_device, volume) = default_endpoint_volume()?;
        unsafe { volume.SetMute(muted, std::ptr::null()) }.map_err(|e| {
            let msg = format!(
                "SetMute(master) failed: {}",
                crate::diagnostics::format_hresult_code(e.code().0)
            );
            crate::diagnostics::record_error("audio", &msg);
            msg
        })?;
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
            if let Some(primary) = group.iter().find(|s| s.is_active).or_else(|| group.first()) {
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

    fn gsmtc_session_is_playing(
        session: &windows::Media::Control::GlobalSystemMediaTransportControlsSession,
    ) -> bool {
        session
            .GetPlaybackInfo()
            .ok()
            .and_then(|i| i.PlaybackStatus().ok())
            .is_some_and(|st| st == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
    }

    pub fn run_media_control_target(
        session_id: Option<&str>,
        app_key: Option<&str>,
        action: &str,
    ) -> Result<(), String> {
        let act = action.trim().to_ascii_lowercase();
        if !matches!(
            act.as_str(),
            "play_pause" | "play" | "pause" | "next" | "previous" | "prev"
        ) {
            return Err(format!("Unknown media action: {action}"));
        }

        let _com = ComGuard::init()?;
        let Ok(op_mgr) = GlobalSystemMediaTransportControlsSessionManager::RequestAsync() else {
            return Ok(());
        };
        let Ok(manager) = op_mgr.get() else {
            return Ok(());
        };

        let sid = session_id.map(str::trim).filter(|s| !s.is_empty());
        let akey = app_key.map(str::trim).filter(|s| !s.is_empty());
        let prefer_paused = act == "play";

        let target_session = if sid.is_some() || akey.is_some() {
            let mut exact_matches = Vec::new();
            let mut ci_matches = Vec::new();
            if let Ok(sessions_vec) = manager.GetSessions() {
                let count = sessions_vec.Size().unwrap_or(0);
                for i in 0..count {
                    let Ok(s) = sessions_vec.GetAt(i) else {
                        continue;
                    };
                    let Ok(h) = s.SourceAppUserModelId() else {
                        continue;
                    };
                    let aumid = h.to_string_lossy();
                    if let Some(target_sid) = sid {
                        if aumid == target_sid {
                            exact_matches.push(s);
                        } else if aumid.eq_ignore_ascii_case(target_sid) {
                            ci_matches.push(s);
                        }
                    } else if let Some(target_app) = akey {
                        if match_gsmtc_to_audio_app(&aumid, target_app) {
                            exact_matches.push(s);
                        }
                    }
                }
            }
            let candidates = if !exact_matches.is_empty() {
                exact_matches
            } else {
                ci_matches
            };
            if candidates.is_empty() {
                return Ok(());
            }
            let preferred_idx = if prefer_paused {
                candidates
                    .iter()
                    .position(|s| !gsmtc_session_is_playing(s))
            } else {
                candidates.iter().position(gsmtc_session_is_playing)
            }
            .unwrap_or(0);
            candidates.into_iter().nth(preferred_idx)
        } else {
            manager.GetCurrentSession().ok().or_else(|| {
                let sessions_vec = manager.GetSessions().ok()?;
                let count = sessions_vec.Size().unwrap_or(0);
                let mut first = None;
                for i in 0..count {
                    let Ok(s) = sessions_vec.GetAt(i) else {
                        continue;
                    };
                    if gsmtc_session_is_playing(&s) {
                        return Some(s);
                    }
                    if first.is_none() {
                        first = Some(s);
                    }
                }
                first
            })
        };

        let Some(session) = target_session else {
            return Ok(());
        };

        let op_res = match act.as_str() {
            "play_pause" => session.TryTogglePlayPauseAsync(),
            "play" => session.TryPlayAsync(),
            "pause" => session.TryPauseAsync(),
            "next" => session.TrySkipNextAsync(),
            "previous" | "prev" => session.TrySkipPreviousAsync(),
            _ => return Err(format!("Unknown media action: {action}")),
        };
        if let Ok(op) = op_res {
            let _ = op.get();
        }
        Ok(())
    }

    pub fn run_media_control(action: &str) -> Result<(), String> {
        run_media_control_target(None, None, action)
    }

    pub fn apply_system_volume(level: u32) -> Result<u32, String> {
        let _com = ComGuard::init()?;
        let clamped = level.min(100);
        let (_device, volume) = default_endpoint_volume()?;
        let scalar = (clamped as f32) / 100.0;
        unsafe { volume.SetMasterVolumeLevelScalar(scalar, std::ptr::null()) }.map_err(|e| {
            let msg = format!(
                "SetMasterVolumeLevelScalar failed: {}",
                crate::diagnostics::format_hresult_code(e.code().0)
            );
            crate::diagnostics::record_error("audio", &msg);
            msg
        })?;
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
                let msg = format!(
                    "SetDefaultEndpoint({role}) failed: {}",
                    crate::diagnostics::format_hresult_code(hr.0)
                );
                crate::diagnostics::record_error("audio", &msg);
                return Err(msg);
            }
        }
        let _ = unsafe { ((*vtbl).set_default_endpoint)(guard.0, id_pcwstr, eCommunications.0) };
        Ok(())
    }
}

#[cfg(not(windows))]
mod win_impl {
    use super::{AudioMixerState, AudioOutputDevice, MediaSessionInfo, MediaState};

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

    pub fn collect_unified_snapshot(
    ) -> Result<(AudioMixerState, MediaState, Vec<MediaSessionInfo>), String> {
        Ok((
            collect_audio_mixer_state()?,
            collect_media_state(None)?,
            collect_media_sessions()?,
        ))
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

    pub fn collect_media_sessions() -> Result<Vec<MediaSessionInfo>, String> {
        Ok(Vec::new())
    }

    pub fn run_media_control_target(
        _session_id: Option<&str>,
        _app_key: Option<&str>,
        _action: &str,
    ) -> Result<(), String> {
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
pub async fn get_audio_media_snapshot(
    target_process: Option<String>,
) -> Result<UnifiedAudioPayload, String> {
    let mut payload = if let Some(snap) = read_fresh_audio_cache(CACHE_MAX_AGE) {
        UnifiedAudioPayload {
            media: snap.media_default,
            mixer: snap.mixer,
            media_sessions: snap.media_sessions,
        }
    } else {
        let (mixer, media_default, media_sessions) =
            tauri::async_runtime::spawn_blocking(win_impl::collect_unified_snapshot)
                .await
                .map_err(|e| e.to_string())??;
        if is_any_audio_ui_visible() {
            store_audio_cache(mixer.clone(), media_default.clone(), media_sessions.clone());
        }
        UnifiedAudioPayload {
            media: media_default,
            mixer,
            media_sessions,
        }
    };

    if let Some(target_raw) = target_process.as_deref() {
        let target = normalize_process_stem(target_raw);
        if !target.is_empty() {
            if let Some(s) = payload.mixer.sessions.iter().find(|s| s.process_name == target) {
                payload.media.volume = u32::from(s.volume);
                payload.media.muted = s.muted;
                payload.media.volume_target = s.display_name.clone();
                payload.media.is_app_volume = true;
            } else {
                payload.media.volume = payload.media.system_volume;
                payload.media.muted = payload.media.system_muted;
                payload.media.volume_target = "Система".to_string();
                payload.media.is_app_volume = false;
            }
        }
    }

    Ok(payload)
}

#[tauri::command]
pub async fn get_media_state(target_process: Option<String>) -> Result<MediaState, String> {
    if is_any_audio_ui_visible()
        && let Some(snap) = read_fresh_audio_cache(CACHE_MAX_AGE)
    {
        if let Some(target_raw) = target_process.as_deref() {
            let target = normalize_process_stem(target_raw);
            if !target.is_empty() {
                let mut state = snap.media_default;
                if let Some(s) = snap.mixer.sessions.iter().find(|s| s.process_name == target) {
                    state.volume = u32::from(s.volume);
                    state.muted = s.muted;
                    state.volume_target = s.display_name.clone();
                    state.is_app_volume = true;
                } else {
                    state.volume = state.system_volume;
                    state.muted = state.system_muted;
                    state.volume_target = "Система".to_string();
                    state.is_app_volume = false;
                }
                return Ok(state);
            }
        }
        return Ok(snap.media_default);
    }

    if target_process.is_none() {
        let (mixer, media_default, media_sessions) =
            tauri::async_runtime::spawn_blocking(win_impl::collect_unified_snapshot)
                .await
                .map_err(|e| e.to_string())??;
        if is_any_audio_ui_visible() {
            store_audio_cache(mixer, media_default.clone(), media_sessions);
        }
        return Ok(media_default);
    }

    tauri::async_runtime::spawn_blocking(move || {
        win_impl::collect_media_state(target_process.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_audio_sessions() -> Result<AudioMixerState, String> {
    if is_any_audio_ui_visible()
        && let Some(snap) = read_fresh_audio_cache(CACHE_MAX_AGE)
    {
        return Ok(snap.mixer);
    }
    let (mixer, media_default, media_sessions) =
        tauri::async_runtime::spawn_blocking(win_impl::collect_unified_snapshot)
            .await
            .map_err(|e| e.to_string())??;
    if is_any_audio_ui_visible() {
        store_audio_cache(mixer.clone(), media_default, media_sessions);
    }
    Ok(mixer)
}

#[tauri::command]
pub async fn set_app_session_volume(process_name: String, volume: u8) -> Result<(), String> {
    let res = tauri::async_runtime::spawn_blocking(move || {
        win_impl::apply_app_session_volume(&process_name, volume)
    })
    .await
    .map_err(|e| e.to_string())?;
    after_audio_mutation();
    res
}

#[tauri::command]
pub async fn set_app_session_mute(process_name: String, muted: bool) -> Result<(), String> {
    let res = tauri::async_runtime::spawn_blocking(move || {
        win_impl::apply_app_session_mute(&process_name, muted)
    })
    .await
    .map_err(|e| e.to_string())?;
    after_audio_mutation();
    res
}

#[tauri::command]
pub async fn set_master_volume(volume: u8) -> Result<(), String> {
    let res = tauri::async_runtime::spawn_blocking(move || {
        win_impl::apply_system_volume(u32::from(volume)).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?;
    after_audio_mutation();
    res
}

#[tauri::command]
pub async fn set_master_mute(muted: bool) -> Result<(), String> {
    let res = tauri::async_runtime::spawn_blocking(move || win_impl::apply_master_mute(muted))
        .await
        .map_err(|e| e.to_string())?;
    after_audio_mutation();
    res
}

#[tauri::command]
pub async fn get_media_sessions() -> Result<Vec<MediaSessionInfo>, String> {
    if is_any_audio_ui_visible()
        && let Some(snap) = read_fresh_audio_cache(CACHE_MAX_AGE)
    {
        return Ok(snap.media_sessions);
    }
    tauri::async_runtime::spawn_blocking(win_impl::collect_media_sessions)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn media_control(action: String) -> Result<(), String> {
    let res = tauri::async_runtime::spawn_blocking(move || win_impl::run_media_control(&action))
        .await
        .map_err(|e| e.to_string())?;
    after_audio_mutation();
    res
}

#[tauri::command]
pub async fn media_control_target(
    session_id: Option<String>,
    app_key: Option<String>,
    action: String,
) -> Result<(), String> {
    let res = tauri::async_runtime::spawn_blocking(move || {
        win_impl::run_media_control_target(session_id.as_deref(), app_key.as_deref(), &action)
    })
    .await
    .map_err(|e| e.to_string())?;
    after_audio_mutation();
    res
}

#[tauri::command]
pub async fn set_system_volume(level: u32) -> Result<u32, String> {
    let res = tauri::async_runtime::spawn_blocking(move || win_impl::apply_system_volume(level))
        .await
        .map_err(|e| e.to_string())?;
    after_audio_mutation();
    res
}

#[tauri::command]
pub async fn toggle_system_mute() -> Result<bool, String> {
    let res = tauri::async_runtime::spawn_blocking(win_impl::flip_system_mute)
        .await
        .map_err(|e| e.to_string())?;
    after_audio_mutation();
    res
}

#[tauri::command]
pub async fn set_island_volume(level: u32, force_system: Option<bool>) -> Result<u32, String> {
    let force = force_system.unwrap_or(false);
    let res =
        tauri::async_runtime::spawn_blocking(move || win_impl::apply_island_volume(level, force))
            .await
            .map_err(|e| e.to_string())?;
    after_audio_mutation();
    res
}

#[tauri::command]
pub async fn toggle_island_mute(force_system: Option<bool>) -> Result<bool, String> {
    let force = force_system.unwrap_or(false);
    let res = tauri::async_runtime::spawn_blocking(move || win_impl::flip_island_mute(force))
        .await
        .map_err(|e| e.to_string())?;
    after_audio_mutation();
    res
}

#[tauri::command]
pub async fn list_audio_outputs() -> Result<Vec<AudioOutputDevice>, String> {
    tauri::async_runtime::spawn_blocking(win_impl::collect_audio_outputs)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_audio_output(app: tauri::AppHandle, device_id: String) -> Result<(), String> {
    let app_for_switch = app.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let preserve_mic = crate::mic_mute::should_preserve_mic_mute_before_output_switch();
        let switch_res = win_impl::switch_audio_output(&device_id);
        match &switch_res {
            Ok(()) => crate::diagnostics::record_info(
                "audio",
                format!("Switched audio output (preserve_mic={preserve_mic})"),
            ),
            Err(err) => crate::diagnostics::record_error(
                "audio",
                format!("Audio output switch failed: {err}"),
            ),
        }
        if preserve_mic {
            crate::mic_mute::enforce_mic_mute_after_output_switch(&app_for_switch);
        }
        switch_res
    })
    .await
    .map_err(|e| e.to_string())?;
    after_audio_mutation();
    res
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
    fn audio_snapshot_diff_skips_identical_and_detects_track_or_volume_changes() {
        let base = super::UnifiedAudioPayload {
            media: super::MediaState {
                has_session: true,
                title: "Song A".into(),
                artist: "Artist".into(),
                is_playing: true,
                volume: 50,
                muted: false,
                system_volume: 50,
                system_muted: false,
                volume_target: "Система".into(),
                is_app_volume: false,
                active_media_process: Some("spotify".into()),
                output_device: "Headphones".into(),
            },
            mixer: super::AudioMixerState {
                master_volume: 50,
                master_muted: false,
                master_peak: 0.10,
                active_media_process: Some("spotify".into()),
                sessions: Vec::new(),
            },
            media_sessions: Vec::new(),
        };

        assert!(super::audio_snapshot_changed(None, &base));
        assert!(!super::audio_snapshot_changed(Some(&base), &base));

        // Sub-quantization peak jitter stays silent.
        let mut tiny_jitter = base.clone();
        tiny_jitter.mixer.master_peak = 0.105;
        assert!(!super::audio_snapshot_changed(Some(&base), &tiny_jitter));

        let mut vol_changed = base.clone();
        vol_changed.media.volume = 55;
        assert!(super::audio_snapshot_changed(Some(&base), &vol_changed));

        let mut track_changed = base.clone();
        track_changed.media.title = "Song B".into();
        assert!(super::audio_snapshot_changed(Some(&base), &track_changed));
    }

    #[test]
    fn matches_smtc_aumid_to_process_names() {
        // Spotify Store & Desktop
        assert!(super::aumid_matches_process(
            "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify",
            "Spotify"
        ));
        assert!(super::match_gsmtc_to_audio_app(
            "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify",
            "spotify.exe"
        ));
        assert!(super::match_gsmtc_to_audio_app(
            r"C:\Users\me\AppData\Roaming\Spotify\Spotify.exe",
            "spotify.exe"
        ));

        // Browsers: Opera / OperaGX / Chrome / Edge / Firefox / Yandex
        assert!(super::match_gsmtc_to_audio_app(
            "OperaSoftware.OperaGXStable.123",
            "opera.exe"
        ));
        assert!(super::match_gsmtc_to_audio_app("Opera", "opera.exe"));
        assert!(super::match_gsmtc_to_audio_app("Google.Chrome.ABC", "chrome.exe"));
        assert!(super::aumid_matches_process("Chrome", "chrome"));
        assert!(super::aumid_matches_process("MSEdge", "msedge"));
        assert!(super::match_gsmtc_to_audio_app(
            "Microsoft.MicrosoftEdge.Stable_8wekyb3d8bbwe!App",
            "msedge.exe"
        ));
        assert!(super::aumid_matches_process("308046B0AF4A39CB", "firefox"));
        assert!(super::match_gsmtc_to_audio_app("Mozilla.Firefox", "firefox.exe"));
        assert!(super::aumid_matches_process("Yandex.Browser.ABC", "browser"));

        // Telegram Store & Desktop
        assert!(super::match_gsmtc_to_audio_app(
            "Telegram.TelegramDesktop_t4vj0pshhgkwm!Telegram.TelegramDesktop.Store",
            "telegram.exe"
        ));
        assert!(super::match_gsmtc_to_audio_app("Telegram.exe", "telegram.exe"));

        // Generic Store AUMID derivation & negative cases
        assert_eq!(
            super::derive_app_key_from_aumid("SomeVendor.CoolPlayer_abc123!App"),
            "coolplayer"
        );
        assert!(super::match_gsmtc_to_audio_app(
            "SomeVendor.CoolPlayer_abc123!App",
            "coolplayer.exe"
        ));
        assert!(!super::aumid_matches_process("Spotify.exe", "chrome"));
        assert!(!super::match_gsmtc_to_audio_app("MSEdge", "knowledge.exe"));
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
                is_state_active: false,
                peak: 0.0,
                is_audible: false,
                is_registered_game: false,
                icon_data_url: None,
                has_media_session: false,
                media_session_id: None,
                media_is_playing: false,
                media_title: None,
                media_artist: None,
            },
            super::AppAudioSession {
                process_name: "chrome".into(),
                display_name: "Chrome".into(),
                volume: 100,
                muted: false,
                is_active: true,
                is_state_active: true,
                peak: 0.25,
                is_audible: true,
                is_registered_game: false,
                icon_data_url: None,
                has_media_session: true,
                media_session_id: Some("Chrome".into()),
                media_is_playing: true,
                media_title: Some("Track".into()),
                media_artist: Some("Artist".into()),
            },
            super::AppAudioSession {
                process_name: "spotify".into(),
                display_name: "Spotify".into(),
                volume: 65,
                muted: false,
                is_active: true,
                is_state_active: true,
                peak: 0.0,
                is_audible: false,
                is_registered_game: false,
                icon_data_url: None,
                has_media_session: true,
                media_session_id: Some("Spotify.exe".into()),
                media_is_playing: false,
                media_title: Some("Paused".into()),
                media_artist: None,
            },
        ];
        super::sort_app_sessions(&mut list, Some("spotify"));
        assert_eq!(list[0].process_name, "chrome");
        assert_eq!(list[1].process_name, "spotify");
        assert_eq!(list[2].process_name, "discord");
    }

    #[test]
    fn excludes_zero_and_self_pid_from_audio_sessions() {
        assert!(super::should_skip_audio_pid(0, 1234));
        assert!(super::should_skip_audio_pid(1234, 1234));
        assert!(!super::should_skip_audio_pid(5678, 1234));
    }

    #[test]
    fn visibility_flags_gate_audio_poller_activity() {
        super::set_main_visible_flag(false);
        super::set_island_visible_flag(false);
        assert!(!super::is_any_audio_ui_visible());

        super::set_island_visible_flag(true);
        assert!(super::is_any_audio_ui_visible());

        super::set_island_visible_flag(false);
        assert!(!super::is_any_audio_ui_visible());

        super::set_main_visible_flag(true);
        assert!(super::is_any_audio_ui_visible());

        super::set_main_visible_flag(false);
        assert!(!super::is_any_audio_ui_visible());
    }
}
