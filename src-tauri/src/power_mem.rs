//! Safe WebView2 Deep Sleep (`ICoreWebView2_19::SetMemoryUsageTargetLevel` + `ICoreWebView2_3::TrySuspend`),
//! RAII `SuspendGuard` blockers, pre-suspend storage flush handshake, and silent dispatch for `main`.

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

pub const MAIN_SUSPEND_DELAY_SECS: u64 = 50;
pub const QC_SUSPEND_DELAY_SECS: u64 = 30;
pub const ISLAND_LOW_MEM_DELAY_SECS: u64 = 7;
pub const RESUME_PAINT_TIMEOUT_MS: u64 = 120;
const TIMER_POLL_STEP_SECS: u64 = 5;
const BLOCKER_RECHECK_SECS: u64 = 10;
const PRE_SUSPEND_FLUSH_TIMEOUT_MS: u64 = 1_500;
const SILENT_DISPATCH_SETTLE_MS: u64 = 2_000;
const DEFAULT_FRONTEND_BLOCKER_TTL_SECS: u64 = 300;
const MAX_FRONTEND_BLOCKER_TTL_SECS: u64 = 600;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum WebViewPowerLevel {
    Active,
    Low,
    Suspended,
}

impl WebViewPowerLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            WebViewPowerLevel::Active => "Active",
            WebViewPowerLevel::Low => "Low",
            WebViewPowerLevel::Suspended => "Suspended",
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerDiagnosticsSnapshot {
    pub main_sleep_state: String,
    pub quick_capture_sleep_state: String,
    pub suspend_blockers: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MainSyncStatePayload {
    pub now_epoch_ms: u64,
    pub fired_alarms: Vec<crate::bg_alarms::FiredAlarmRecord>,
    pub audio: Option<crate::media_audio::UnifiedAudioPayload>,
    pub drop_server_status: Option<crate::drop_studio::DropStatusPayload>,
}

struct BlockerEntry {
    id: u64,
    reason: String,
    expires_at: Option<Instant>,
}

struct PowerMemInner {
    main_level: Mutex<WebViewPowerLevel>,
    qc_level: Mutex<WebViewPowerLevel>,
    main_controller_hidden: AtomicBool,
    main_cloaked: AtomicBool,
    main_wake_in_flight: AtomicBool,
    main_sleep_gen: AtomicU64,
    quick_capture_sleep_gen: AtomicU64,
    island_mem_gen: AtomicU64,
    main_wake_seq: AtomicU64,
    next_blocker_id: AtomicU64,
    blockers: Mutex<Vec<BlockerEntry>>,
    next_flush_token: AtomicU64,
    flush_waiters: Mutex<HashMap<u64, Arc<(Mutex<bool>, Condvar)>>>,
    resume_paint_waiters: Mutex<HashMap<u64, Arc<(Mutex<bool>, Condvar)>>>,
    silent_waiters: Mutex<Vec<Arc<(Mutex<bool>, Condvar)>>>,
    low_mem_panels: Mutex<HashSet<String>>,
}

impl Default for PowerMemInner {
    fn default() -> Self {
        Self {
            main_level: Mutex::new(WebViewPowerLevel::Active),
            qc_level: Mutex::new(WebViewPowerLevel::Active),
            main_controller_hidden: AtomicBool::new(false),
            main_cloaked: AtomicBool::new(false),
            main_wake_in_flight: AtomicBool::new(false),
            main_sleep_gen: AtomicU64::new(0),
            quick_capture_sleep_gen: AtomicU64::new(0),
            island_mem_gen: AtomicU64::new(0),
            main_wake_seq: AtomicU64::new(0),
            next_blocker_id: AtomicU64::new(1),
            blockers: Mutex::new(Vec::new()),
            next_flush_token: AtomicU64::new(1),
            flush_waiters: Mutex::new(HashMap::new()),
            resume_paint_waiters: Mutex::new(HashMap::new()),
            silent_waiters: Mutex::new(Vec::new()),
            low_mem_panels: Mutex::new(HashSet::new()),
        }
    }
}

static POWER_MEM: OnceLock<PowerMemInner> = OnceLock::new();

fn inner() -> &'static PowerMemInner {
    POWER_MEM.get_or_init(PowerMemInner::default)
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn prune_expired(list: &mut Vec<BlockerEntry>, now: Instant) {
    list.retain(|entry| entry.expires_at.map(|exp| exp > now).unwrap_or(true));
}

fn acquire_blocker_with_ttl(reason: impl Into<String>, ttl: Option<Duration>) -> u64 {
    let st = inner();
    let id = st.next_blocker_id.fetch_add(1, Ordering::Relaxed);
    let expires_at = ttl.map(|d| Instant::now() + d);
    let clean_reason = reason.into();
    if let Ok(mut list) = st.blockers.lock() {
        prune_expired(&mut list, Instant::now());
        list.push(BlockerEntry {
            id,
            reason: clean_reason,
            expires_at,
        });
    }
    id
}

fn release_blocker_by_id(id: u64) {
    if let Ok(mut list) = inner().blockers.lock() {
        list.retain(|entry| entry.id != id);
    }
}

pub struct SuspendGuard {
    id: u64,
}

impl Drop for SuspendGuard {
    fn drop(&mut self) {
        release_blocker_by_id(self.id);
    }
}

pub fn acquire_suspend_blocker(reason: impl Into<String>) -> SuspendGuard {
    SuspendGuard {
        id: acquire_blocker_with_ttl(reason, None),
    }
}

pub fn active_blockers_snapshot() -> Vec<String> {
    let Ok(mut list) = inner().blockers.lock() else {
        return Vec::new();
    };
    prune_expired(&mut list, Instant::now());
    let mut out = Vec::with_capacity(list.len());
    for entry in list.iter() {
        if !out.iter().any(|x| x == &entry.reason) {
            out.push(entry.reason.clone());
        }
    }
    out
}

pub fn has_active_blockers() -> bool {
    let Ok(mut list) = inner().blockers.lock() else {
        return false;
    };
    prune_expired(&mut list, Instant::now());
    !list.is_empty()
}

pub fn get_main_level() -> WebViewPowerLevel {
    inner()
        .main_level
        .lock()
        .map(|g| *g)
        .unwrap_or(WebViewPowerLevel::Active)
}

pub fn get_qc_level() -> WebViewPowerLevel {
    inner()
        .qc_level
        .lock()
        .map(|g| *g)
        .unwrap_or(WebViewPowerLevel::Active)
}

fn set_main_level(level: WebViewPowerLevel) {
    if let Ok(mut g) = inner().main_level.lock() {
        *g = level;
    }
}

fn set_qc_level(level: WebViewPowerLevel) {
    if let Ok(mut g) = inner().qc_level.lock() {
        *g = level;
    }
}

pub fn is_main_suspended() -> bool {
    get_main_level() == WebViewPowerLevel::Suspended
}

pub fn needs_main_cloak_on_wake() -> bool {
    get_main_level() == WebViewPowerLevel::Suspended
        || inner().main_controller_hidden.load(Ordering::SeqCst)
}

pub fn is_main_cloaked() -> bool {
    inner().main_cloaked.load(Ordering::SeqCst)
}

pub fn is_main_wake_in_flight() -> bool {
    inner().main_wake_in_flight.load(Ordering::SeqCst)
}

pub fn set_main_wake_in_flight(in_flight: bool) {
    inner().main_wake_in_flight.store(in_flight, Ordering::SeqCst);
}

#[cfg(windows)]
pub fn set_main_window_cloak(app: &tauri::AppHandle, cloaked: bool) -> bool {
    use std::ffi::c_void;
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CLOAK};

    let Some(main_win) = app.get_window("main") else {
        if !cloaked {
            inner().main_cloaked.store(false, Ordering::SeqCst);
        }
        return false;
    };
    let Ok(raw_hwnd) = main_win.hwnd() else {
        if !cloaked {
            inner().main_cloaked.store(false, Ordering::SeqCst);
        }
        return false;
    };
    let hwnd = windows::Win32::Foundation::HWND(raw_hwnd.0);
    let val: i32 = if cloaked { 1 } else { 0 };
    let ok = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_CLOAK,
            (&val as *const i32).cast::<c_void>(),
            std::mem::size_of::<i32>() as u32,
        )
        .is_ok()
    };
    if ok {
        inner().main_cloaked.store(cloaked, Ordering::SeqCst);
    } else if !cloaked {
        inner().main_cloaked.store(false, Ordering::SeqCst);
    }
    ok
}

#[cfg(not(windows))]
pub fn set_main_window_cloak(_app: &tauri::AppHandle, cloaked: bool) -> bool {
    if !cloaked {
        inner().main_cloaked.store(false, Ordering::SeqCst);
    }
    false
}

pub fn register_resume_paint_waiter(wake_gen: u64) -> Arc<(Mutex<bool>, Condvar)> {
    let waiter = Arc::new((Mutex::new(false), Condvar::new()));
    if let Ok(mut map) = inner().resume_paint_waiters.lock() {
        map.insert(wake_gen, Arc::clone(&waiter));
    }
    waiter
}

pub fn unregister_resume_paint_waiter(wake_gen: u64) {
    if let Ok(mut map) = inner().resume_paint_waiters.lock() {
        map.remove(&wake_gen);
    }
}

fn signal_resume_paint_waiter(wake_gen: u64) -> bool {
    let waiter = inner()
        .resume_paint_waiters
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&wake_gen));
    if let Some(w) = waiter {
        let (lock, cvar) = &*w;
        if let Ok(mut done) = lock.lock() {
            *done = true;
            cvar.notify_all();
        }
        return true;
    }
    false
}

pub fn cancel_and_uncloak_main(app: &tauri::AppHandle) {
    inner().main_wake_in_flight.store(false, Ordering::SeqCst);
    let waiters: Vec<_> = inner()
        .resume_paint_waiters
        .lock()
        .ok()
        .map(|mut map| map.drain().map(|(_, v)| v).collect())
        .unwrap_or_default();
    for w in waiters {
        let (lock, cvar) = &*w;
        if let Ok(mut done) = lock.lock() {
            *done = true;
            cvar.notify_all();
        }
    }
    if is_main_cloaked() {
        set_main_window_cloak(app, false);
    }
}

pub fn next_main_wake_seq() -> u64 {
    inner().main_wake_seq.fetch_add(1, Ordering::SeqCst) + 1
}

pub fn current_main_wake_seq() -> u64 {
    inner().main_wake_seq.load(Ordering::SeqCst)
}

fn is_main_hwnd_visible(app: &tauri::AppHandle) -> bool {
    app.get_window("main")
        .map(|w| w.is_visible().unwrap_or(true))
        .unwrap_or(false)
}

fn is_qc_hwnd_visible(app: &tauri::AppHandle) -> bool {
    app.get_webview_window("quick_capture")
        .map(|w| w.is_visible().unwrap_or(true))
        .unwrap_or(false)
}

fn is_island_hwnd_visible(app: &tauri::AppHandle) -> bool {
    app.get_webview_window("dynamic_island")
        .map(|w| w.is_visible().unwrap_or(true))
        .unwrap_or(false)
}

#[cfg(windows)]
fn set_island_memory_level(app: &tauri::AppHandle, low: bool, expected_gen: Option<u64>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2_19,
    };
    use wv2_windows_core::Interface;

    let Some(wv) = app.get_webview("dynamic_island") else {
        return;
    };
    let app_ui = app.clone();
    let _ = wv.with_webview(move |platform_wv| unsafe {
        if low {
            if let Some(exp) = expected_gen {
                if inner().island_mem_gen.load(Ordering::SeqCst) != exp {
                    return;
                }
            }
            if is_island_hwnd_visible(&app_ui) {
                return;
            }
        }
        // Strictly MemoryUsageTargetLevel only — NEVER SetIsVisible(false) or TrySuspend() on island.
        let controller = platform_wv.controller();
        if let Ok(core_wv) = controller.CoreWebView2()
            && let Ok(wv19) = core_wv.cast::<ICoreWebView2_19>()
        {
            let level = if low {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            };
            let _ = wv19.SetMemoryUsageTargetLevel(level);
        }
    });
}

#[cfg(not(windows))]
fn set_island_memory_level(_app: &tauri::AppHandle, _low: bool, _expected_gen: Option<u64>) {}

pub fn on_island_shown(app: &tauri::AppHandle) {
    inner().island_mem_gen.fetch_add(1, Ordering::SeqCst);
    set_island_memory_level(app, false, None);
}

pub fn on_island_hidden(app: &tauri::AppHandle) {
    let expected_gen = inner().island_mem_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let app_clone = app.clone();
    let _ = std::thread::Builder::new()
        .name("slate-island-mem-timer".to_string())
        .spawn(move || {
            for _ in 0..ISLAND_LOW_MEM_DELAY_SECS {
                if inner().island_mem_gen.load(Ordering::SeqCst) != expected_gen {
                    return;
                }
                std::thread::sleep(Duration::from_secs(1));
            }
            if inner().island_mem_gen.load(Ordering::SeqCst) != expected_gen
                || is_island_hwnd_visible(&app_clone)
            {
                return;
            }
            set_island_memory_level(&app_clone, true, Some(expected_gen));
        });
}

fn can_suspend_main(app: &tauri::AppHandle, expected_gen: u64) -> bool {
    inner().main_sleep_gen.load(Ordering::SeqCst) == expected_gen
        && !crate::media_audio::is_main_window_visible()
        && !is_main_hwnd_visible(app)
        && !has_active_blockers()
}

fn can_suspend_qc(app: &tauri::AppHandle, expected_gen: u64) -> bool {
    inner().quick_capture_sleep_gen.load(Ordering::SeqCst) == expected_gen
        && !is_qc_hwnd_visible(app)
}

pub fn power_diagnostics_snapshot() -> PowerDiagnosticsSnapshot {
    PowerDiagnosticsSnapshot {
        main_sleep_state: get_main_level().as_str().to_string(),
        quick_capture_sleep_state: get_qc_level().as_str().to_string(),
        suspend_blockers: active_blockers_snapshot(),
    }
}

#[derive(Clone, Copy)]
enum SuspendTarget {
    Main,
    QuickCapture,
    ChildPanel,
}

impl SuspendTarget {
    fn set_suspended(self) {
        match self {
            SuspendTarget::Main => set_main_level(WebViewPowerLevel::Suspended),
            SuspendTarget::QuickCapture => set_qc_level(WebViewPowerLevel::Suspended),
            SuspendTarget::ChildPanel => {}
        }
    }
}

#[cfg(windows)]
fn set_webview_memory_level_checked(
    app: &tauri::AppHandle,
    wv: &tauri::Webview,
    target: SuspendTarget,
    expected_gen: u64,
    low: bool,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2_19,
    };
    use wv2_windows_core::Interface;

    let app_ui = app.clone();
    let _ = wv.with_webview(move |platform_wv| unsafe {
        if low {
            let allowed = match target {
                SuspendTarget::Main | SuspendTarget::ChildPanel => {
                    can_suspend_main(&app_ui, expected_gen)
                }
                SuspendTarget::QuickCapture => can_suspend_qc(&app_ui, expected_gen),
            };
            if !allowed {
                return;
            }
        }
        let controller = platform_wv.controller();
        if let Ok(core_wv) = controller.CoreWebView2()
            && let Ok(wv19) = core_wv.cast::<ICoreWebView2_19>()
        {
            let level = if low {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            };
            let _ = wv19.SetMemoryUsageTargetLevel(level);
        }
    });
}

#[cfg(not(windows))]
fn set_webview_memory_level_checked(
    _app: &tauri::AppHandle,
    _wv: &tauri::Webview,
    _target: SuspendTarget,
    _expected_gen: u64,
    _low: bool,
) {
}

#[cfg(windows)]
fn suspend_webview_async(
    app: &tauri::AppHandle,
    wv: &tauri::Webview,
    target: SuspendTarget,
    expected_gen: u64,
    update_state: bool,
) {
    if cfg!(debug_assertions) && matches!(target, SuspendTarget::Main) {
        // Keep `main` out of `TrySuspend()` in `tauri dev` so CLI's injected `autoreload.js`
        // WebSocket stays connected and does not reload the page 5 s after waking from tray.
        set_webview_memory_level_checked(app, wv, SuspendTarget::Main, expected_gen, true);
        return;
    }
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2_19, ICoreWebView2_3,
    };
    use webview2_com::TrySuspendCompletedHandler;
    use wv2_windows_core::Interface;

    let app_ui = app.clone();
    let _ = wv.with_webview(move |platform_wv| unsafe {
        let allowed = match target {
            SuspendTarget::Main | SuspendTarget::ChildPanel => {
                can_suspend_main(&app_ui, expected_gen)
            }
            SuspendTarget::QuickCapture => can_suspend_qc(&app_ui, expected_gen),
        };
        if !allowed {
            return;
        }
        let controller = platform_wv.controller();
        let Ok(core_wv) = controller.CoreWebView2() else {
            return;
        };

        // Step 1: lower memory target first.
        if let Ok(wv19) = core_wv.cast::<ICoreWebView2_19>() {
            let _ = wv19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
        }
        // Step 2: explicitly hide controller (TrySuspend returns FALSE otherwise).
        if matches!(target, SuspendTarget::Main) {
            inner().main_controller_hidden.store(true, Ordering::SeqCst);
        }
        let _ = controller.SetIsVisible(false);

        // Step 3: invoke TrySuspend asynchronously without blocking the tao UI/STA thread.
        let Ok(wv3) = core_wv.cast::<ICoreWebView2_3>() else {
            return;
        };
        let wv3_cb = wv3.clone();
        let core_cb = core_wv.clone();
        let ctrl_cb = controller.clone();
        let app_cb = app_ui.clone();
        let handler = TrySuspendCompletedHandler::create(Box::new(move |hr, is_successful| {
            let aborted = match target {
                SuspendTarget::Main | SuspendTarget::ChildPanel => {
                    !can_suspend_main(&app_cb, expected_gen)
                }
                SuspendTarget::QuickCapture => !can_suspend_qc(&app_cb, expected_gen),
            };
            if aborted {
                // Window woke up while TrySuspend was in flight — resume immediately.
                let _ = wv3_cb.Resume();
                if let Ok(wv19) = core_cb.cast::<ICoreWebView2_19>() {
                    let _ = wv19
                        .SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
                }
                let should_show = match target {
                    SuspendTarget::Main => {
                        crate::media_audio::is_main_window_visible()
                            || is_main_hwnd_visible(&app_cb)
                    }
                    SuspendTarget::QuickCapture => {
                        get_qc_level() == WebViewPowerLevel::Active || is_qc_hwnd_visible(&app_cb)
                    }
                    SuspendTarget::ChildPanel => false,
                };
                if should_show {
                    if matches!(target, SuspendTarget::Main) {
                        inner().main_controller_hidden.store(false, Ordering::SeqCst);
                    }
                    let _ = ctrl_cb.SetIsVisible(true);
                }
                return Ok(());
            }

            if update_state && hr.is_ok() && is_successful {
                target.set_suspended();
            }
            Ok(())
        }));
        let _ = wv3.TrySuspend(&handler);
    });
}

#[cfg(not(windows))]
fn suspend_webview_async(
    _app: &tauri::AppHandle,
    _wv: &tauri::Webview,
    _target: SuspendTarget,
    _expected_gen: u64,
    _update_state: bool,
) {
}

#[cfg(windows)]
unsafe fn set_controller_bg_color_raw(
    controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
    rgb: (u8, u8, u8),
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller2, COREWEBVIEW2_COLOR,
    };
    use wv2_windows_core::Interface;

    if let Ok(ctrl2) = controller.cast::<ICoreWebView2Controller2>() {
        unsafe {
            let _ = ctrl2.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR {
                A: 255,
                R: rgb.0,
                G: rgb.1,
                B: rgb.2,
            });
        }
    }
}

#[cfg(windows)]
pub fn apply_main_webview_bg_color(app: &tauri::AppHandle, rgb: (u8, u8, u8)) {
    let Some(wv) = app.get_webview("main") else {
        return;
    };
    let _ = wv.with_webview(move |platform_wv| unsafe {
        let controller = platform_wv.controller();
        set_controller_bg_color_raw(&controller, rgb);
    });
}

#[cfg(not(windows))]
pub fn apply_main_webview_bg_color(_app: &tauri::AppHandle, _rgb: (u8, u8, u8)) {}

#[cfg(windows)]
fn resume_webview_nonblocking(
    wv: &tauri::Webview,
    set_visible: bool,
    bg_rgb: Option<(u8, u8, u8)>,
    done_signal: Option<Arc<(Mutex<bool>, Condvar)>>,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL, ICoreWebView2_19, ICoreWebView2_3,
    };
    use wv2_windows_core::Interface;

    let _ = wv.with_webview(move |platform_wv| unsafe {
        let controller = platform_wv.controller();
        if let Some(rgb) = bg_rgb {
            set_controller_bg_color_raw(&controller, rgb);
        }
        if let Ok(core_wv) = controller.CoreWebView2() {
            if let Ok(wv3) = core_wv.cast::<ICoreWebView2_3>() {
                let _ = wv3.Resume();
            }
            if let Ok(wv19) = core_wv.cast::<ICoreWebView2_19>() {
                let _ = wv19
                    .SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
            }
        }
        if set_visible {
            let _ = controller.SetIsVisible(true);
        }
        if let Some(sig) = done_signal {
            let (lock, cvar) = &*sig;
            if let Ok(mut done) = lock.lock() {
                *done = true;
                cvar.notify_all();
            }
        }
    });
}

#[cfg(not(windows))]
fn resume_webview_nonblocking(
    _wv: &tauri::Webview,
    _set_visible: bool,
    _bg_rgb: Option<(u8, u8, u8)>,
    done_signal: Option<Arc<(Mutex<bool>, Condvar)>>,
) {
    if let Some(sig) = done_signal {
        let (lock, cvar) = &*sig;
        if let Ok(mut done) = lock.lock() {
            *done = true;
            cvar.notify_all();
        }
    }
}

fn sleep_cancellable(total_secs: u64, current_gen: impl Fn() -> u64, expected_gen: u64) -> bool {
    let mut elapsed = 0u64;
    while elapsed < total_secs {
        if current_gen() != expected_gen {
            return false;
        }
        let step = (total_secs - elapsed).min(TIMER_POLL_STEP_SECS);
        std::thread::sleep(Duration::from_secs(step));
        elapsed += step;
    }
    current_gen() == expected_gen
}

fn wait_for_pre_suspend_flush(app: &tauri::AppHandle) {
    let st = inner();
    let token = st.next_flush_token.fetch_add(1, Ordering::Relaxed);
    let waiter = Arc::new((Mutex::new(false), Condvar::new()));
    if let Ok(mut map) = st.flush_waiters.lock() {
        map.insert(token, Arc::clone(&waiter));
    }

    let _ = app.emit_to(
        "main",
        "slate:before-suspend",
        serde_json::json!({ "token": token }),
    );

    let (lock, cvar) = &*waiter;
    if let Ok(guard) = lock.lock() {
        let _ = cvar.wait_timeout_while(
            guard,
            Duration::from_millis(PRE_SUSPEND_FLUSH_TIMEOUT_MS),
            |done| !*done,
        );
    }

    if let Ok(mut map) = st.flush_waiters.lock() {
        map.remove(&token);
    }
}

fn mark_child_panel_low(label: &str) {
    if let Ok(mut set) = inner().low_mem_panels.lock() {
        set.insert(label.to_string());
    }
}

fn take_child_panel_low(label: &str) -> bool {
    inner()
        .low_mem_panels
        .lock()
        .map(|mut set| set.remove(label))
        .unwrap_or(false)
}

#[cfg(windows)]
fn set_child_panel_memory_normal_nonblocking(wv: &tauri::Webview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL, ICoreWebView2_19,
    };
    use wv2_windows_core::Interface;

    let _ = wv.with_webview(move |platform_wv| unsafe {
        let controller = platform_wv.controller();
        if let Ok(core_wv) = controller.CoreWebView2()
            && let Ok(wv19) = core_wv.cast::<ICoreWebView2_19>()
        {
            let _ = wv19
                .SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
        }
    });
}

#[cfg(not(windows))]
fn set_child_panel_memory_normal_nonblocking(_wv: &tauri::Webview) {}

/// Restores a child web panel from `LOW` to `NORMAL` memory target on demand without blocking.
/// Instant no-op when the panel is not tracked in `low_mem_panels`.
pub fn ensure_child_panel_normal(wv: &tauri::Webview) {
    if !take_child_panel_low(wv.label()) {
        return;
    }
    set_child_panel_memory_normal_nonblocking(wv);
}

/// Removes a closed/destroyed child web panel ID from `low_mem_panels`.
pub fn forget_child_panel(label: &str) {
    if let Ok(mut set) = inner().low_mem_panels.lock() {
        set.remove(label);
    }
}

pub fn on_main_hidden(app: &tauri::AppHandle) {
    if crate::media_audio::is_main_window_visible() || is_main_hwnd_visible(app) {
        return;
    }
    // Cancel any in-flight delayed wake show before arming a new sleep timer.
    inner().main_wake_seq.fetch_add(1, Ordering::SeqCst);
    cancel_and_uncloak_main(app);
    let expected_gen = inner().main_sleep_gen.fetch_add(1, Ordering::SeqCst) + 1;
    set_main_level(WebViewPowerLevel::Low);

    if let Some(main_win) = app.get_window("main") {
        for wv in main_win.webviews() {
            let target = if wv.label() == "main" {
                SuspendTarget::Main
            } else {
                mark_child_panel_low(wv.label());
                SuspendTarget::ChildPanel
            };
            set_webview_memory_level_checked(app, &wv, target, expected_gen, true);
        }
    } else if let Some(main_wv) = app.get_webview("main") {
        set_webview_memory_level_checked(app, &main_wv, SuspendTarget::Main, expected_gen, true);
    }

    let app_clone = app.clone();
    let _ = std::thread::Builder::new()
        .name("slate-main-sleep-timer".to_string())
        .spawn(move || {
            if !sleep_cancellable(
                MAIN_SUSPEND_DELAY_SECS,
                || inner().main_sleep_gen.load(Ordering::SeqCst),
                expected_gen,
            ) {
                return;
            }
            if crate::media_audio::is_main_window_visible() || is_main_hwnd_visible(&app_clone) {
                return;
            }

            while has_active_blockers() {
                if !sleep_cancellable(
                    BLOCKER_RECHECK_SECS,
                    || inner().main_sleep_gen.load(Ordering::SeqCst),
                    expected_gen,
                ) || crate::media_audio::is_main_window_visible()
                    || is_main_hwnd_visible(&app_clone)
                {
                    return;
                }
            }

            // Guarantee any debounced localStorage writes finish before WebView2 freezes.
            wait_for_pre_suspend_flush(&app_clone);

            if !can_suspend_main(&app_clone, expected_gen) {
                return;
            }

            // Only hard-suspend `main`; child web panels stay in soft LOW memory to avoid
            // blocking the shared STA UI thread on cross-environment COM resume after paging.
            if let Some(main_win) = app_clone.get_window("main") {
                for wv in main_win.webviews() {
                    if wv.label() == "main" {
                        suspend_webview_async(&app_clone, &wv, SuspendTarget::Main, expected_gen, true);
                    }
                }
            } else if let Some(main_wv) = app_clone.get_webview("main") {
                suspend_webview_async(&app_clone, &main_wv, SuspendTarget::Main, expected_gen, true);
            }
        });
}

pub fn on_main_focused(app: &tauri::AppHandle) {
    if !is_main_hwnd_visible(app) {
        return;
    }
    if is_main_cloaked() && !is_main_wake_in_flight() {
        cancel_and_uncloak_main(app);
    }
    crate::media_audio::set_main_visible_flag(true);
    inner().main_sleep_gen.fetch_add(1, Ordering::SeqCst);
    if get_main_level() != WebViewPowerLevel::Active {
        let _ = on_main_shown(app);
    }
}

pub fn on_main_shown(app: &tauri::AppHandle) -> (bool, Option<Arc<(Mutex<bool>, Condvar)>>) {
    // Flip visible flag BEFORE bumping generation so racing TrySuspend handlers see visible=true.
    crate::media_audio::set_main_visible_flag(true);
    inner().main_sleep_gen.fetch_add(1, Ordering::SeqCst);
    let needs_cloak = needs_main_cloak_on_wake();
    set_main_level(WebViewPowerLevel::Active);
    inner().main_controller_hidden.store(false, Ordering::SeqCst);

    let bg_rgb = crate::surface::current_main_bg_rgb(app);
    let barrier = needs_cloak.then(|| Arc::new((Mutex::new(false), Condvar::new())));
    let mut signaled_main = false;

    if let Some(main_win) = app.get_window("main") {
        for wv in main_win.webviews() {
            if wv.label() == "main" {
                signaled_main = true;
                resume_webview_nonblocking(&wv, true, Some(bg_rgb), barrier.clone());
            }
        }
    } else if let Some(main_wv) = app.get_webview("main") {
        signaled_main = true;
        resume_webview_nonblocking(&main_wv, true, Some(bg_rgb), barrier.clone());
    }

    (needs_cloak, if signaled_main { barrier } else { None })
}

pub fn emit_main_sync_state(app: &tauri::AppHandle) {
    let fired_alarms = crate::bg_alarms::drain_fired_alarms(app);
    let audio = crate::media_audio::get_cached_unified_payload();
    let drop_server_status = app
        .try_state::<crate::drop_studio::DropServerState>()
        .and_then(|st| crate::drop_studio::drop_server_status(app.clone(), st).ok());

    let payload = MainSyncStatePayload {
        now_epoch_ms: now_epoch_ms(),
        fired_alarms,
        audio,
        drop_server_status,
    };
    let _ = app.emit_to("main", "slate:sync-state", payload);
}

/// Delivers an event to `main` even while `main` is in Deep Sleep without calling `show()`.
pub fn dispatch_to_main_silent<P: Serialize + Clone + Send + 'static>(
    app: &tauri::AppHandle,
    event_name: &'static str,
    payload: P,
) {
    if (crate::media_audio::is_main_window_visible() || is_main_hwnd_visible(app))
        && !is_main_suspended()
    {
        let _ = app.emit_to("main", event_name, payload);
        return;
    }

    let was_suspended = is_main_suspended();
    inner().main_sleep_gen.fetch_add(1, Ordering::SeqCst);
    set_main_level(WebViewPowerLevel::Low);

    if let Some(main_win) = app.get_window("main") {
        for wv in main_win.webviews() {
            if wv.label() == "main" {
                resume_webview_nonblocking(&wv, false, None, None);
            }
        }
    } else if let Some(main_wv) = app.get_webview("main") {
        resume_webview_nonblocking(&main_wv, false, None, None);
    }

    let waiter = Arc::new((Mutex::new(false), Condvar::new()));
    if let Ok(mut waiters) = inner().silent_waiters.lock() {
        waiters.push(Arc::clone(&waiter));
    }

    let app_clone = app.clone();
    let _ = std::thread::Builder::new()
        .name("slate-silent-dispatch".to_string())
        .spawn(move || {
            let _guard = acquire_suspend_blocker("silent_main_dispatch");
            if was_suspended {
                std::thread::sleep(Duration::from_millis(80));
            }
            let _ = app_clone.emit_to("main", event_name, payload);

            let (lock, cvar) = &*waiter;
            if let Ok(guard) = lock.lock() {
                let _ = cvar.wait_timeout_while(
                    guard,
                    Duration::from_millis(SILENT_DISPATCH_SETTLE_MS),
                    |done| !*done,
                );
            }
            if let Ok(mut waiters) = inner().silent_waiters.lock() {
                waiters.retain(|w| !Arc::ptr_eq(w, &waiter));
            }
            drop(_guard);

            if !crate::media_audio::is_main_window_visible() && !is_main_hwnd_visible(&app_clone) {
                on_main_hidden(&app_clone);
            }
        });
}

pub fn on_quick_capture_hidden(app: &tauri::AppHandle) {
    let expected_gen = inner().quick_capture_sleep_gen.fetch_add(1, Ordering::SeqCst) + 1;
    set_qc_level(WebViewPowerLevel::Low);

    if let Some(qc_wv) = app.get_webview("quick_capture") {
        set_webview_memory_level_checked(app, &qc_wv, SuspendTarget::QuickCapture, expected_gen, true);
    }

    let app_clone = app.clone();
    let _ = std::thread::Builder::new()
        .name("slate-qc-sleep-timer".to_string())
        .spawn(move || {
            if !sleep_cancellable(
                QC_SUSPEND_DELAY_SECS,
                || inner().quick_capture_sleep_gen.load(Ordering::SeqCst),
                expected_gen,
            ) {
                return;
            }
            if !can_suspend_qc(&app_clone, expected_gen) {
                return;
            }
            if let Some(qc_wv) = app_clone.get_webview("quick_capture") {
                suspend_webview_async(
                    &app_clone,
                    &qc_wv,
                    SuspendTarget::QuickCapture,
                    expected_gen,
                    true,
                );
            }
        });
}

pub fn on_quick_capture_shown(app: &tauri::AppHandle) {
    inner().quick_capture_sleep_gen.fetch_add(1, Ordering::SeqCst);
    set_qc_level(WebViewPowerLevel::Active);
    if let Some(qc_wv) = app.get_webview("quick_capture") {
        resume_webview_nonblocking(&qc_wv, true, None, None);
    }
}

/// Resumes all suspended WebViews before exit or NSIS update so `EBWebView` file locks release cleanly.
pub fn resume_all_for_exit(app: &tauri::AppHandle) {
    inner().main_sleep_gen.fetch_add(1, Ordering::SeqCst);
    inner().quick_capture_sleep_gen.fetch_add(1, Ordering::SeqCst);
    inner().island_mem_gen.fetch_add(1, Ordering::SeqCst);
    inner().main_wake_seq.fetch_add(1, Ordering::SeqCst);
    cancel_and_uncloak_main(app);
    inner().main_controller_hidden.store(false, Ordering::SeqCst);
    if let Ok(mut set) = inner().low_mem_panels.lock() {
        set.clear();
    }
    set_main_level(WebViewPowerLevel::Active);
    set_qc_level(WebViewPowerLevel::Active);

    if let Some(main_win) = app.get_window("main") {
        for wv in main_win.webviews() {
            resume_webview_nonblocking(&wv, false, None, None);
        }
    } else if let Some(main_wv) = app.get_webview("main") {
        resume_webview_nonblocking(&main_wv, false, None, None);
    }
    if let Some(qc_wv) = app.get_webview("quick_capture") {
        resume_webview_nonblocking(&qc_wv, false, None, None);
    }
}

#[tauri::command]
pub fn acquire_frontend_suspend_blocker(reason: String, ttl_secs: Option<u64>) -> u64 {
    let clamped = ttl_secs
        .unwrap_or(DEFAULT_FRONTEND_BLOCKER_TTL_SECS)
        .clamp(1, MAX_FRONTEND_BLOCKER_TTL_SECS);
    let clean = reason.trim();
    let label = if clean.is_empty() {
        "frontend_task".to_string()
    } else {
        clean.chars().take(48).collect()
    };
    acquire_blocker_with_ttl(label, Some(Duration::from_secs(clamped)))
}

#[tauri::command]
pub fn release_frontend_suspend_blocker(id: u64) {
    release_blocker_by_id(id);
}

#[tauri::command]
pub fn confirm_before_suspend_flushed(token: u64) {
    let waiter = inner()
        .flush_waiters
        .lock()
        .ok()
        .and_then(|map| map.get(&token).cloned());
    if let Some(w) = waiter {
        let (lock, cvar) = &*w;
        if let Ok(mut done) = lock.lock() {
            *done = true;
            cvar.notify_all();
        }
    }
}

#[tauri::command]
pub fn confirm_silent_dispatch() {
    let waiters: Vec<_> = inner()
        .silent_waiters
        .lock()
        .ok()
        .map(|list| list.clone())
        .unwrap_or_default();
    for w in waiters {
        let (lock, cvar) = &*w;
        if let Ok(mut done) = lock.lock() {
            *done = true;
            cvar.notify_all();
        }
    }
}

#[tauri::command]
pub fn confirm_main_resume_paint(wake_gen: u64) {
    let _ = signal_resume_paint_waiter(wake_gen);
}

#[cfg(test)]
mod tests {
    use super::{
        acquire_blocker_with_ttl, acquire_suspend_blocker, active_blockers_snapshot,
        release_blocker_by_id,
    };
    use std::time::Duration;

    #[test]
    fn suspend_guard_increments_and_releases_on_drop() {
        let tag = format!("test_raii_{}", std::process::id());
        assert!(!active_blockers_snapshot().contains(&tag));

        {
            let _guard = acquire_suspend_blocker(tag.clone());
            assert!(active_blockers_snapshot().contains(&tag));
        }

        assert!(!active_blockers_snapshot().contains(&tag));
    }

    #[test]
    fn frontend_blocker_ttl_expires_automatically() {
        let tag = format!("test_ttl_{}", std::process::id());
        let id = acquire_blocker_with_ttl(tag.clone(), Some(Duration::from_millis(25)));
        assert!(active_blockers_snapshot().contains(&tag));
        std::thread::sleep(Duration::from_millis(45));
        assert!(!active_blockers_snapshot().contains(&tag));
        release_blocker_by_id(id);
    }

    #[test]
    fn sleep_gen_and_wake_seq_invalidate_stale_tokens() {
        let st = super::inner();
        let old_main = st.main_sleep_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        let next_main = st.main_sleep_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        assert_ne!(old_main, next_main);
        assert_eq!(st.main_sleep_gen.load(std::sync::atomic::Ordering::SeqCst), next_main);

        let old_qc = st
            .quick_capture_sleep_gen
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        let next_qc = st
            .quick_capture_sleep_gen
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        assert_ne!(old_qc, next_qc);

        let w1 = super::next_main_wake_seq();
        let w2 = super::next_main_wake_seq();
        assert!(w2 > w1);
        assert_eq!(super::current_main_wake_seq(), w2);

        let old_island = st
            .island_mem_gen
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        let next_island = st
            .island_mem_gen
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        assert_ne!(old_island, next_island);
        assert_eq!(
            st.island_mem_gen.load(std::sync::atomic::Ordering::SeqCst),
            next_island
        );
    }

    #[test]
    fn resume_paint_waiter_signals_matching_gen_only() {
        let g1 = super::next_main_wake_seq();
        let g2 = super::next_main_wake_seq();
        let w1 = super::register_resume_paint_waiter(g1);
        let w2 = super::register_resume_paint_waiter(g2);

        assert!(!super::signal_resume_paint_waiter(g2 + 999));
        assert!(!*w1.0.lock().unwrap());
        assert!(!*w2.0.lock().unwrap());

        assert!(super::signal_resume_paint_waiter(g1));
        assert!(*w1.0.lock().unwrap());
        assert!(!*w2.0.lock().unwrap());

        // Second signal for already-removed gen returns false.
        assert!(!super::signal_resume_paint_waiter(g1));
        super::unregister_resume_paint_waiter(g2);
    }

    #[test]
    fn low_mem_panels_tracks_single_take_and_forget() {
        let pid = std::process::id();
        let p1 = format!("test_low_mem_1_{pid}");
        let p2 = format!("test_low_mem_2_{pid}");

        super::mark_child_panel_low(&p1);
        super::mark_child_panel_low(&p2);

        assert!(super::take_child_panel_low(&p1));
        assert!(!super::take_child_panel_low(&p1));

        super::forget_child_panel(&p2);
        assert!(!super::take_child_panel_low(&p2));
        super::forget_child_panel(&p2);
    }
}
