//! Live Window Switcher for Slate v3.0 (Stage 1).
//! Powers MRU window jump, `Shift+Enter` side-by-side 50/50 snapping (reusing `window_layouts`
//! unmaximize + DWM inset math), async `WM_CLOSE` / `SW_MINIMIZE`, and Focus Sweep (`SW_MINIMIZE`
//! only — zero `SW_HIDE`, zero low-level keyboard hooks).

use serde::Serialize;

use crate::window_manager::RectI32;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedWindowLabel {
    pub primary: String,
    pub app_name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SweepCandidate {
    pub hwnd: isize,
    pub rect: RectI32,
    pub monitor_id: isize,
    pub is_minimized: bool,
    pub is_topmost: bool,
    pub is_elevated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketWindowBinding {
    pub hwnd: isize,
    pub exe_name: String,
    pub exe_path: Option<String>,
    pub title: String,
    pub aumid: Option<String>,
    pub class_name: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PocketToggleAction {
    Unavailable,
    Dismiss {
        pocket_hwnd: isize,
        restore_hwnd: Option<isize>,
    },
    Summon {
        pocket_hwnd: isize,
        new_prev_hwnd: Option<isize>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PocketMatchCandidate {
    pub hwnd: isize,
    pub exe_name: String,
    pub exe_path: Option<String>,
    pub aumid: Option<String>,
    pub class_name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowPlaceMode {
    LeftHalf,
    RightHalf,
    Maximize,
    PairWithActive,
}

pub fn parse_window_place_mode(raw: &str) -> Option<WindowPlaceMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "left" | "left_half" => Some(WindowPlaceMode::LeftHalf),
        "right" | "right_half" => Some(WindowPlaceMode::RightHalf),
        "maximize" | "max" | "full" => Some(WindowPlaceMode::Maximize),
        "pair" | "split" | "50/50" => Some(WindowPlaceMode::PairWithActive),
        _ => None,
    }
}

/// Smart `Alt+Q` state machine: dismisses ONLY when pocket window is truly foreground;
/// if user clicked away to another app, re-summons pocket window and remembers the new `prev_hwnd`.
pub fn decide_pocket_toggle(
    resolved_pocket_hwnd: Option<isize>,
    current_fg_hwnd: isize,
    current_fg_is_own_pid: bool,
    saved_prev_hwnd: isize,
    saved_prev_is_valid_external: bool,
) -> PocketToggleAction {
    let Some(pocket_hwnd) = resolved_pocket_hwnd.filter(|&h| h != 0) else {
        return PocketToggleAction::Unavailable;
    };
    if current_fg_hwnd == pocket_hwnd {
        let restore_hwnd = (saved_prev_hwnd != 0
            && saved_prev_hwnd != pocket_hwnd
            && saved_prev_is_valid_external)
            .then_some(saved_prev_hwnd);
        PocketToggleAction::Dismiss {
            pocket_hwnd,
            restore_hwnd,
        }
    } else {
        let new_prev_hwnd =
            (current_fg_hwnd != 0 && !current_fg_is_own_pid).then_some(current_fg_hwnd);
        PocketToggleAction::Summon {
            pocket_hwnd,
            new_prev_hwnd,
        }
    }
}

/// Fallback matcher when a pinned pocket window's HWND died (e.g. app restarted).
/// Priority: exact AUMID -> normalized exe path -> exe name + window class -> exe name.
pub fn match_pocket_fallback_hwnd(
    binding: &PocketWindowBinding,
    candidates: &[PocketMatchCandidate],
) -> Option<isize> {
    if let Some(want_aumid) = binding.aumid.as_deref().map(str::trim).filter(|s| !s.is_empty())
        && let Some(found) = candidates.iter().find(|c| {
            c.aumid
                .as_deref()
                .is_some_and(|a| a.eq_ignore_ascii_case(want_aumid))
        })
    {
        return Some(found.hwnd);
    }

    if let Some(want_path) = binding
        .exe_path
        .as_deref()
        .map(crate::window_focus::norm)
        .filter(|s| !s.is_empty())
        && let Some(found) = candidates.iter().find(|c| {
            c.exe_path
                .as_deref()
                .is_some_and(|p| crate::window_focus::norm(p) == want_path)
        })
    {
        return Some(found.hwnd);
    }

    let want_exe = binding.exe_name.trim().to_ascii_lowercase();
    if !want_exe.is_empty() {
        if let Some(want_cls) = binding
            .class_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && let Some(found) = candidates.iter().find(|c| {
                c.exe_name.eq_ignore_ascii_case(&want_exe)
                    && c.class_name.eq_ignore_ascii_case(want_cls)
            })
        {
            return Some(found.hwnd);
        }
        if let Some(found) = candidates
            .iter()
            .find(|c| c.exe_name.eq_ignore_ascii_case(&want_exe))
        {
            return Some(found.hwnd);
        }
    }
    None
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveWindowEntry {
    pub hwnd: isize,
    pub pid: u32,
    pub title: String,
    pub primary_title: String,
    pub app_name: String,
    pub exe_name: String,
    pub exe_path: Option<String>,
    pub folder_path: Option<String>,
    pub icon_path: Option<String>,
    pub monitor_index: usize,
    pub is_minimized: bool,
    pub is_elevated: bool,
    pub is_current: bool,
    pub is_pocket: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveWindowsPayload {
    pub windows: Vec<LiveWindowEntry>,
    pub active_hwnd: isize,
    pub swept_count: usize,
    pub sweep_candidate_count: usize,
    pub pocket_window: Option<PocketWindowBinding>,
}

fn friendly_app_name(exe_name: &str) -> String {
    let raw = exe_name.trim();
    let stem = raw
        .strip_suffix(".exe")
        .or_else(|| raw.strip_suffix(".EXE"))
        .unwrap_or(raw);
    let lower = stem.to_ascii_lowercase();
    let mapped = match lower.as_str() {
        "code" | "code - insiders" => "VS Code",
        "cursor" => "Cursor",
        "opera" => "Opera",
        "chrome" => "Chrome",
        "msedge" => "Edge",
        "firefox" => "Firefox",
        "brave" => "Brave",
        "vivaldi" => "Vivaldi",
        "telegram" => "Telegram",
        "discord" => "Discord",
        "spotify" => "Spotify",
        "windowsterminal" | "wt" => "Terminal",
        "powershell" | "pwsh" => "PowerShell",
        "cmd" => "CMD",
        "explorer" => "Explorer",
        "winword" | "word" => "Word",
        "excel" => "Excel",
        "powerpnt" => "PowerPoint",
        "acad" => "AutoCAD",
        "obsidian" => "Obsidian",
        "notion" => "Notion",
        "figma" => "Figma",
        "slack" => "Slack",
        "notepad" => "Notepad",
        "notepad++" => "Notepad++",
        "steam" => "Steam",
        "obs64" => "OBS Studio",
        _ => "",
    };
    if !mapped.is_empty() {
        return mapped.to_string();
    }
    let mut chars = stem.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
        None => raw.to_string(),
    }
}

fn is_redundant_app_suffix(segment: &str, app_name: &str) -> bool {
    let s = segment.trim().to_lowercase();
    if s.is_empty() {
        return true;
    }
    let app = app_name.trim().to_lowercase();
    if !app.is_empty() && (s == app || s.contains(&app)) {
        return true;
    }
    matches!(
        s.as_str(),
        "visual studio code"
            | "google chrome"
            | "microsoft edge"
            | "mozilla firefox"
            | "opera"
            | "microsoft word"
            | "microsoft excel"
            | "microsoft powerpoint"
            | "блокнот"
            | "проводник"
            | "провідник"
            | "file explorer"
            | "windows terminal"
            | "telegram desktop"
    )
}

fn leaf_folder_label(folder_path: &str) -> String {
    let trimmed = folder_path.trim().trim_end_matches(['\\', '/']);
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.len() == 2 && trimmed.ends_with(':') {
        return format!("{trimmed}\\");
    }
    trimmed
        .rsplit(['\\', '/'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed)
        .to_string()
}

pub fn parse_window_display_label(
    raw_title: &str,
    exe_name: &str,
    explorer_folder: Option<&str>,
) -> ParsedWindowLabel {
    let app_name = friendly_app_name(exe_name);
    if let Some(folder) = explorer_folder.map(str::trim).filter(|s| !s.is_empty()) {
        let leaf = leaf_folder_label(folder);
        if !leaf.is_empty() {
            return ParsedWindowLabel {
                primary: leaf,
                app_name: "Explorer".to_string(),
            };
        }
    }

    let cleaned = raw_title.trim();
    if cleaned.is_empty() {
        return ParsedWindowLabel {
            primary: if app_name.is_empty() {
                "Window".to_string()
            } else {
                app_name.clone()
            },
            app_name,
        };
    }

    for sep in [" — ", " – ", " - ", " | "] {
        let parts: Vec<&str> = cleaned.split(sep).collect();
        if parts.len() >= 2 {
            let last = parts[parts.len() - 1];
            if is_redundant_app_suffix(last, &app_name) {
                let head = parts[..parts.len() - 1].join(sep).trim().to_string();
                if !head.is_empty() {
                    return ParsedWindowLabel {
                        primary: head,
                        app_name,
                    };
                }
            }
        }
    }

    ParsedWindowLabel {
        primary: cleaned.to_string(),
        app_name,
    }
}

pub fn validate_side_by_side_pair(left_hwnd: isize, right_hwnd: isize) -> Result<(), &'static str> {
    if left_hwnd == 0 || right_hwnd == 0 || left_hwnd == right_hwnd {
        return Err("cannot_split_same_window");
    }
    Ok(())
}

fn rect_area(r: RectI32) -> i64 {
    (r.right - r.left).max(0) as i64 * (r.bottom - r.top).max(0) as i64
}

fn intersection_area(a: RectI32, b: RectI32) -> i64 {
    let w = (a.right.min(b.right) - a.left.max(b.left)).max(0) as i64;
    let h = (a.bottom.min(b.bottom) - a.top.max(b.top)).max(0) as i64;
    w * h
}

/// Selects non-minimized, non-topmost, non-elevated background windows to minimize in Focus Sweep.
/// Keeps either the active split pair/group on the same monitor (<15% overlap) or the top-2 MRU pair.
pub fn select_windows_to_sweep(
    candidates: &[SweepCandidate],
    active_hwnd: isize,
    mru: &[isize],
) -> Vec<isize> {
    let mut keep = std::collections::HashSet::new();
    let eligible_visible: Vec<&SweepCandidate> = candidates
        .iter()
        .filter(|c| !c.is_minimized && !c.is_topmost && c.hwnd != 0)
        .collect();

    if let Some(active) = eligible_visible.iter().copied().find(|c| c.hwnd == active_hwnd) {
        keep.insert(active.hwnd);
        let mut found_split = false;
        for cand in &eligible_visible {
            if cand.hwnd == active.hwnd || cand.monitor_id != active.monitor_id {
                continue;
            }
            let cand_area = rect_area(cand.rect);
            if cand_area <= 0 {
                continue;
            }
            let overlap = intersection_area(active.rect, cand.rect);
            if overlap * 100 < cand_area * 15 {
                keep.insert(cand.hwnd);
                found_split = true;
            }
        }
        if !found_split {
            if let Some(&prev_mru) = mru.iter().find(|&&h| {
                h != active.hwnd && eligible_visible.iter().any(|c| c.hwnd == h)
            }) {
                keep.insert(prev_mru);
            }
        }
    } else {
        for &h in mru {
            if eligible_visible.iter().any(|c| c.hwnd == h) {
                keep.insert(h);
                if keep.len() >= 2 {
                    break;
                }
            }
        }
    }

    candidates
        .iter()
        .filter(|c| {
            c.hwnd != 0
                && !c.is_minimized
                && !c.is_topmost
                && !c.is_elevated
                && !keep.contains(&c.hwnd)
        })
        .map(|c| c.hwnd)
        .collect()
}

#[cfg(windows)]
mod win_switch {
    use super::{
        decide_pocket_toggle, match_pocket_fallback_hwnd, parse_window_display_label,
        select_windows_to_sweep, validate_side_by_side_pair, LiveWindowEntry, LiveWindowsPayload,
        PocketMatchCandidate, PocketToggleAction, PocketWindowBinding, SweepCandidate,
        WindowPlaceMode,
    };
    use crate::settings::{PocketWindowPref, SettingsState};
    use crate::window_layouts::target_window_rect_with_dwm_insets;
    use crate::window_manager::{
        collect_work_monitors, enumerate_raw_user_windows, extract_exe_basename, get_mru_hwnds,
        get_window_aumid, get_window_class, get_window_rects, get_window_title,
        is_explorer_file_window_class, is_process_elevated, RectI32, WorkMonitor,
    };
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::path::Path;
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;
    use tauri::Manager;
    use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, HWND, LPARAM, WPARAM};
    use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONEAREST};
    use windows::Win32::System::Threading::{
        AttachThreadInput, GetCurrentProcessId, GetCurrentThreadId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, BringWindowToTop, GetForegroundWindow, GetWindowLongPtrW,
        GetWindowThreadProcessId, IsHungAppWindow, IsIconic, IsWindow, IsWindowVisible,
        PostMessageW, SetForegroundWindow, SetWindowPos, ShowWindowAsync, ASFW_ANY, GWL_EXSTYLE,
        GWL_STYLE, HWND_TOP, SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SW_MAXIMIZE, SW_MINIMIZE,
        SW_RESTORE, WM_CLOSE, WS_CAPTION, WS_EX_TOPMOST, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_POPUP,
        WS_THICKFRAME,
    };

    #[derive(Default)]
    struct PocketRuntimeState {
        binding: Option<PocketWindowBinding>,
        prev_hwnd: isize,
    }

    static ICON_PATH_CACHE: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();
    static LAST_SWEPT_HWNDS: OnceLock<Mutex<Vec<isize>>> = OnceLock::new();
    static POCKET_STATE: OnceLock<Mutex<PocketRuntimeState>> = OnceLock::new();

    fn icon_cache() -> &'static Mutex<HashMap<String, Option<String>>> {
        ICON_PATH_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn swept_slot() -> &'static Mutex<Vec<isize>> {
        LAST_SWEPT_HWNDS.get_or_init(|| Mutex::new(Vec::new()))
    }

    fn pocket_slot() -> &'static Mutex<PocketRuntimeState> {
        POCKET_STATE.get_or_init(|| Mutex::new(PocketRuntimeState::default()))
    }

    pub fn record_swept_hwnds(hwnds: Vec<isize>) {
        if let Ok(mut slot) = swept_slot().lock() {
            *slot = hwnds;
        }
    }

    pub fn init_pocket_from_settings(app: &tauri::AppHandle) {
        let Some(pref) = app
            .try_state::<SettingsState>()
            .and_then(|s| s.pocket_window())
        else {
            return;
        };
        if let Ok(mut st) = pocket_slot().lock() {
            st.binding = Some(PocketWindowBinding {
                hwnd: 0,
                exe_name: pref.exe_name,
                exe_path: pref.exe_path,
                title: pref.title,
                aumid: pref.aumid,
                class_name: pref.class_name,
            });
            st.prev_hwnd = 0;
        }
    }

    fn resolve_live_pocket_hwnd() -> (Option<PocketWindowBinding>, Option<isize>) {
        let binding = match pocket_slot().lock() {
            Ok(st) => st.binding.clone(),
            Err(_) => return (None, None),
        };
        let Some(mut cur) = binding else {
            return (None, None);
        };
        let own_pid = unsafe { GetCurrentProcessId() };
        if cur.hwnd != 0 {
            let hwnd = HWND(cur.hwnd as *mut c_void);
            let alive = unsafe { IsWindow(hwnd).as_bool() }
                && !is_splash_popup(hwnd)
                && window_pid(hwnd) != own_pid;
            if alive {
                return (Some(cur.clone()), Some(cur.hwnd));
            }
        }

        let want_aumid = cur.aumid.is_some();
        let candidates: Vec<PocketMatchCandidate> = enumerate_raw_user_windows(true)
            .into_iter()
            .filter(|w| !is_splash_popup(w.hwnd))
            .map(|w| {
                let exe_name = w
                    .exe_path
                    .as_deref()
                    .map(extract_exe_basename)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| w.class.clone());
                let aumid = if want_aumid {
                    get_window_aumid(w.hwnd)
                } else {
                    None
                };
                PocketMatchCandidate {
                    hwnd: w.hwnd.0 as isize,
                    exe_name,
                    exe_path: w.exe_path,
                    aumid,
                    class_name: w.class,
                }
            })
            .collect();

        let matched = match_pocket_fallback_hwnd(&cur, &candidates);
        cur.hwnd = matched.unwrap_or(0);
        if let Ok(mut st) = pocket_slot().lock() {
            if let Some(ref mut b) = st.binding {
                b.hwnd = cur.hwnd;
            }
        }
        (Some(cur), matched)
    }

    pub fn get_pocket_window() -> Option<PocketWindowBinding> {
        resolve_live_pocket_hwnd().0
    }

    pub fn set_pocket_window(
        app: &tauri::AppHandle,
        hwnd_raw: isize,
    ) -> Result<PocketWindowBinding, String> {
        if hwnd_raw == 0 {
            return Err("invalid_hwnd".to_string());
        }
        let hwnd = HWND(hwnd_raw as *mut c_void);
        if !unsafe { IsWindow(hwnd).as_bool() } {
            return Err("window_closed".to_string());
        }
        let pid = window_pid(hwnd);
        if pid == 0 || pid == unsafe { GetCurrentProcessId() } {
            return Err("invalid_window".to_string());
        }

        let class_name = get_window_class(hwnd);
        let title = get_window_title(hwnd);
        let aumid = get_window_aumid(hwnd);
        let exe_path = enumerate_raw_user_windows(true)
            .into_iter()
            .find(|w| w.hwnd.0 as isize == hwnd_raw)
            .and_then(|w| w.exe_path);
        let exe_name = exe_path
            .as_deref()
            .map(extract_exe_basename)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| class_name.clone());

        let binding = PocketWindowBinding {
            hwnd: hwnd_raw,
            exe_name: exe_name.clone(),
            exe_path: exe_path.clone(),
            title: title.clone(),
            aumid: aumid.clone(),
            class_name: (!class_name.is_empty()).then_some(class_name),
        };
        if let Ok(mut st) = pocket_slot().lock() {
            st.binding = Some(binding.clone());
            st.prev_hwnd = 0;
        }
        let _ = crate::settings::set_pocket_window_pref(
            app,
            Some(PocketWindowPref {
                exe_name,
                exe_path,
                aumid,
                class_name: binding.class_name.clone(),
                title,
            }),
        );
        Ok(binding)
    }

    pub fn clear_pocket_window(app: &tauri::AppHandle) -> Result<(), String> {
        if let Ok(mut st) = pocket_slot().lock() {
            st.binding = None;
            st.prev_hwnd = 0;
        }
        crate::settings::set_pocket_window_pref(app, None)
    }

    fn show_pocket_hint(app: &tauri::AppHandle, title: &str, subtitle: &str) {
        crate::island::push_pocket_hint_toast(app, title.to_string(), subtitle.to_string());
    }

    pub fn toggle_pocket_window_for_hotkey(app: &tauri::AppHandle) -> Result<String, String> {
        let lang = crate::settings::app_effective_language(app);
        let (binding_opt, resolved_hwnd) = resolve_live_pocket_hwnd();
        let Some(binding) = binding_opt else {
            let (t, s) = match lang.as_str() {
                "en" => ("Pocket window not set", "Pin any window in Alt+Space"),
                "uk" => ("Кишенькове вікно не задано", "Закріпіть вікно в Alt+Space"),
                _ => ("Карманное окно не задано", "Закрепите окно в Alt+Space"),
            };
            show_pocket_hint(app, t, s);
            return Ok("unassigned".to_string());
        };
        if resolved_hwnd.is_none() {
            let app_label = if binding.exe_name.is_empty() {
                binding.title.as_str()
            } else {
                binding.exe_name.as_str()
            };
            let (t, s) = match lang.as_str() {
                "en" => ("Pocket app is closed", app_label),
                "uk" => ("Програму закрито", app_label),
                _ => ("Приложение закрыто", app_label),
            };
            show_pocket_hint(app, t, s);
            return Ok("closed".to_string());
        }

        let own_pid = unsafe { GetCurrentProcessId() };
        let fg = unsafe { GetForegroundWindow() };
        let fg_raw = fg.0 as isize;
        let fg_is_own = fg_raw != 0 && window_pid(fg) == own_pid;
        let saved_prev = pocket_slot().lock().map(|s| s.prev_hwnd).unwrap_or(0);
        let saved_prev_valid = if saved_prev != 0 {
            let prev_hwnd = HWND(saved_prev as *mut c_void);
            unsafe {
                IsWindow(prev_hwnd).as_bool()
                    && IsWindowVisible(prev_hwnd).as_bool()
                    && window_pid(prev_hwnd) != own_pid
            }
        } else {
            false
        };

        match decide_pocket_toggle(
            resolved_hwnd,
            fg_raw,
            fg_is_own,
            saved_prev,
            saved_prev_valid,
        ) {
            PocketToggleAction::Unavailable => Ok("closed".to_string()),
            PocketToggleAction::Dismiss {
                pocket_hwnd,
                restore_hwnd,
            } => {
                if let Ok(mut st) = pocket_slot().lock() {
                    st.prev_hwnd = 0;
                }
                let p_hwnd = HWND(pocket_hwnd as *mut c_void);
                unsafe {
                    let _ = ShowWindowAsync(p_hwnd, SW_MINIMIZE);
                }
                if let Some(prev) = restore_hwnd {
                    let _ = focus_live_window(prev);
                }
                Ok("dismissed".to_string())
            }
            PocketToggleAction::Summon {
                pocket_hwnd,
                new_prev_hwnd,
            } => {
                if let Some(prev) = new_prev_hwnd
                    && let Ok(mut st) = pocket_slot().lock()
                {
                    st.prev_hwnd = prev;
                }
                let p_hwnd = HWND(pocket_hwnd as *mut c_void);
                if unsafe { IsIconic(p_hwnd).as_bool() && !IsHungAppWindow(p_hwnd).as_bool() } {
                    unsafe {
                        let _ = ShowWindowAsync(p_hwnd, SW_RESTORE);
                    }
                }
                focus_live_window(pocket_hwnd)?;
                Ok("summoned".to_string())
            }
        }
    }

    fn is_splash_popup(hwnd: HWND) -> bool {
        let style = unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) } as u32;
        let is_popup = (style & WS_POPUP.0) != 0;
        let has_chrome =
            (style & (WS_CAPTION.0 | WS_THICKFRAME.0 | WS_MINIMIZEBOX.0 | WS_MAXIMIZEBOX.0)) != 0;
        is_popup && !has_chrome
    }

    fn is_topmost(hwnd: HWND) -> bool {
        (unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32 & WS_EX_TOPMOST.0) != 0
    }

    fn window_pid(hwnd: HWND) -> u32 {
        let mut pid = 0u32;
        unsafe {
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        pid
    }

    fn cached_icon_for_exe(cache_dir: Option<&Path>, exe_path: Option<&str>) -> Option<String> {
        let raw = exe_path?.trim();
        if raw.is_empty() {
            return None;
        }
        let key = raw.to_ascii_lowercase();
        if let Ok(map) = icon_cache().lock()
            && let Some(cached) = map.get(&key)
        {
            return cached.clone();
        }
        let dir = cache_dir?;
        let resolved = crate::apps::ensure_cached_icon_in_dir(dir, raw);
        if let Ok(mut map) = icon_cache().lock() {
            map.insert(key, resolved.clone());
        }
        resolved
    }

    fn monitor_index_map(monitors: &[WorkMonitor]) -> HashMap<isize, usize> {
        let mut sorted: Vec<&WorkMonitor> = monitors.iter().collect();
        sorted.sort_by_key(|m| (!m.is_primary, m.rc_work.left, m.rc_work.top));
        sorted
            .into_iter()
            .enumerate()
            .map(|(i, m)| (m.hmonitor, i + 1))
            .collect()
    }

    fn collect_sweep_candidates() -> Vec<SweepCandidate> {
        let mut out = Vec::new();
        for w in enumerate_raw_user_windows(true) {
            let hwnd_raw = w.hwnd.0 as isize;
            if hwnd_raw == 0 || is_splash_popup(w.hwnd) {
                continue;
            }
            let mon = unsafe { MonitorFromWindow(w.hwnd, MONITOR_DEFAULTTONEAREST) }.0 as isize;
            let rect = get_window_rects(w.hwnd)
                .map(|(_, ext)| ext)
                .unwrap_or(RectI32 {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                });
            out.push(SweepCandidate {
                hwnd: hwnd_raw,
                rect,
                monitor_id: mon,
                is_minimized: w.is_iconic,
                is_topmost: is_topmost(w.hwnd),
                is_elevated: is_process_elevated(w.pid),
            });
        }
        out
    }

    pub fn list_live_windows(app: &tauri::AppHandle) -> LiveWindowsPayload {
        let active_hwnd = crate::quick_capture::last_external_hwnd();
        let (pocket_window, pocket_hwnd_live) = resolve_live_pocket_hwnd();
        let mru = get_mru_hwnds();
        let mru_pos: HashMap<isize, usize> =
            mru.iter().enumerate().map(|(i, &h)| (h, i)).collect();

        let raw_windows = enumerate_raw_user_windows(true);
        let has_explorer = raw_windows
            .iter()
            .any(|w| is_explorer_file_window_class(&w.class));
        let explorer_folders = if has_explorer {
            crate::window_layouts::collect_explorer_folders()
        } else {
            HashMap::new()
        };

        let monitors = collect_work_monitors();
        let mon_indices = monitor_index_map(&monitors);
        let cache_dir = crate::apps::app_icons_cache_dir_pub(app).ok();

        let mut sweep_candidates = Vec::with_capacity(raw_windows.len());
        let mut entries = Vec::with_capacity(raw_windows.len());

        for w in raw_windows {
            let hwnd_raw = w.hwnd.0 as isize;
            if hwnd_raw == 0 || is_splash_popup(w.hwnd) {
                continue;
            }
            let mon = unsafe { MonitorFromWindow(w.hwnd, MONITOR_DEFAULTTONEAREST) }.0 as isize;
            let mon_idx = mon_indices.get(&mon).copied().unwrap_or(1);
            let rect = get_window_rects(w.hwnd)
                .map(|(_, ext)| ext)
                .unwrap_or(RectI32 {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                });
            let is_elevated = is_process_elevated(w.pid);
            let is_tm = is_topmost(w.hwnd);

            sweep_candidates.push(SweepCandidate {
                hwnd: hwnd_raw,
                rect,
                monitor_id: mon,
                is_minimized: w.is_iconic,
                is_topmost: is_tm,
                is_elevated,
            });

            let folder_path = if is_explorer_file_window_class(&w.class) {
                explorer_folders
                    .get(&hwnd_raw)
                    .and_then(|v| v.first())
                    .cloned()
            } else {
                None
            };
            let exe_name = w
                .exe_path
                .as_deref()
                .map(extract_exe_basename)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| w.class.clone());
            let parsed = parse_window_display_label(&w.title, &exe_name, folder_path.as_deref());
            let icon_path = cached_icon_for_exe(cache_dir.as_deref(), w.exe_path.as_deref());

            entries.push(LiveWindowEntry {
                hwnd: hwnd_raw,
                pid: w.pid,
                title: w.title,
                primary_title: parsed.primary,
                app_name: parsed.app_name,
                exe_name,
                exe_path: w.exe_path,
                folder_path,
                icon_path,
                monitor_index: mon_idx,
                is_minimized: w.is_iconic,
                is_elevated,
                is_current: active_hwnd != 0 && hwnd_raw == active_hwnd,
                is_pocket: pocket_hwnd_live.is_some_and(|p| p == hwnd_raw),
            });
        }

        entries.sort_by(|a, b| {
            let rank = |item: &LiveWindowEntry| -> (u8, usize, bool, String) {
                if item.is_current {
                    (0, 0, item.is_minimized, item.primary_title.to_lowercase())
                } else if let Some(&pos) = mru_pos.get(&item.hwnd) {
                    (1, pos, item.is_minimized, item.primary_title.to_lowercase())
                } else {
                    (
                        2,
                        usize::MAX,
                        item.is_minimized,
                        item.primary_title.to_lowercase(),
                    )
                }
            };
            rank(a).cmp(&rank(b))
        });

        let sweep_candidate_count =
            select_windows_to_sweep(&sweep_candidates, active_hwnd, &mru).len();

        let swept_count = if let Ok(mut slot) = swept_slot().lock() {
            slot.retain(|&h| {
                let hwnd = HWND(h as *mut c_void);
                unsafe { IsWindow(hwnd).as_bool() && IsIconic(hwnd).as_bool() }
            });
            slot.len()
        } else {
            0
        };

        LiveWindowsPayload {
            windows: entries,
            active_hwnd,
            swept_count,
            sweep_candidate_count,
            pocket_window,
        }
    }

    pub fn focus_live_window(hwnd_raw: isize) -> Result<(), String> {
        if hwnd_raw == 0 {
            return Err("invalid_hwnd".to_string());
        }
        let hwnd = HWND(hwnd_raw as *mut c_void);
        unsafe {
            if !IsWindow(hwnd).as_bool() {
                return Err("window_closed".to_string());
            }
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindowAsync(hwnd, SW_RESTORE);
            }
            let _ = AllowSetForegroundWindow(ASFW_ANY);
            let _ = SetForegroundWindow(hwnd);
            let fg = GetForegroundWindow();
            if fg != hwnd
                && !fg.0.is_null()
                && !IsHungAppWindow(fg).as_bool()
                && !IsHungAppWindow(hwnd).as_bool()
            {
                let cur_tid = GetCurrentThreadId();
                let fg_tid = GetWindowThreadProcessId(fg, None);
                if fg_tid != 0 && fg_tid != cur_tid {
                    let attached = AttachThreadInput(cur_tid, fg_tid, true).as_bool();
                    let _ = BringWindowToTop(hwnd);
                    let _ = SetForegroundWindow(hwnd);
                    if attached {
                        let _ = AttachThreadInput(cur_tid, fg_tid, false);
                    }
                }
            }
        }
        Ok(())
    }

    pub fn snap_side_by_side(left_raw: isize, right_raw: isize) -> Result<(), String> {
        validate_side_by_side_pair(left_raw, right_raw).map_err(str::to_string)?;
        let left_hwnd = HWND(left_raw as *mut c_void);
        let right_hwnd = HWND(right_raw as *mut c_void);

        unsafe {
            if !IsWindow(left_hwnd).as_bool() || !IsWindow(right_hwnd).as_bool() {
                return Err("window_closed".to_string());
            }
        }
        let own_pid = unsafe { GetCurrentProcessId() };
        let left_pid = window_pid(left_hwnd);
        let right_pid = window_pid(right_hwnd);
        if left_pid == own_pid || right_pid == own_pid {
            return Err("cannot_split_own_window".to_string());
        }
        if is_process_elevated(left_pid) || is_process_elevated(right_pid) {
            return Err("elevated_window".to_string());
        }

        let monitors = collect_work_monitors();
        let left_mon = unsafe { MonitorFromWindow(left_hwnd, MONITOR_DEFAULTTONEAREST) }.0 as isize;
        let target_mon = monitors
            .iter()
            .find(|m| m.hmonitor == left_mon)
            .or_else(|| monitors.iter().find(|m| m.is_primary))
            .or_else(|| monitors.first())
            .ok_or_else(|| "no_monitor".to_string())?;

        let zero_r = RectI32 {
            left: 0,
            top: 0,
            right: 100,
            bottom: 100,
        };
        let pairs = [
            (left_hwnd, (0.0, 0.0, 0.5, 1.0)),
            (right_hwnd, (0.5, 0.0, 0.5, 1.0)),
        ];

        for (hwnd, rel) in pairs {
            unsafe {
                // Uses SetWindowPlacement + clears WPF_RESTORETOMAXIMIZED so Chromium/Opera accept 50/50.
                crate::window_layouts::restore_window_for_layout(hwnd, false);
                let (win_r, ext_r) = get_window_rects(hwnd).unwrap_or((zero_r, zero_r));
                let (tx, ty, tw, th) =
                    target_window_rect_with_dwm_insets(rel, target_mon.rc_work, win_r, ext_r);
                if let Err(err) = SetWindowPos(
                    hwnd,
                    HWND_TOP,
                    tx,
                    ty,
                    tw,
                    th,
                    SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
                ) && err.code() == ERROR_ACCESS_DENIED.to_hresult()
                {
                    return Err("elevated_window".to_string());
                }
            }
        }

        // Allow Chromium/Electron/cross-DPI frame insets to settle before Pass 2 correction.
        std::thread::sleep(Duration::from_millis(70));
        let work_w = (target_mon.rc_work.right - target_mon.rc_work.left).max(1) as f64;
        for (hwnd, rel) in pairs {
            unsafe {
                if !IsWindow(hwnd).as_bool() || !IsWindowVisible(hwnd).as_bool() {
                    continue;
                }
                if let Some((win_r, ext_r)) = get_window_rects(hwnd) {
                    let desired_l = target_mon.rc_work.left + (rel.0 * work_w).round() as i32;
                    let desired_r =
                        target_mon.rc_work.left + ((rel.0 + rel.2) * work_w).round() as i32;
                    let err_px = (ext_r.left - desired_l)
                        .abs()
                        .max((ext_r.top - target_mon.rc_work.top).abs())
                        .max((ext_r.right - desired_r).abs())
                        .max((ext_r.bottom - target_mon.rc_work.bottom).abs());
                    if err_px > 3 {
                        let (fx, fy, fw, fh) = target_window_rect_with_dwm_insets(
                            rel,
                            target_mon.rc_work,
                            win_r,
                            ext_r,
                        );
                        let _ = SetWindowPos(
                            hwnd,
                            HWND_TOP,
                            fx,
                            fy,
                            fw,
                            fh,
                            SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
                        );
                    }
                }
            }
        }

        let _ = focus_live_window(left_raw);
        let _ = focus_live_window(right_raw);
        Ok(())
    }

    pub fn place_single_window(
        hwnd_raw: isize,
        mode: WindowPlaceMode,
        active_raw: isize,
    ) -> Result<(), String> {
        if mode == WindowPlaceMode::PairWithActive
            && super::validate_side_by_side_pair(active_raw, hwnd_raw).is_ok()
            && snap_side_by_side(active_raw, hwnd_raw).is_ok()
        {
            return Ok(());
        }

        if hwnd_raw == 0 {
            return Err("invalid_hwnd".to_string());
        }
        let hwnd = HWND(hwnd_raw as *mut c_void);
        if !unsafe { IsWindow(hwnd).as_bool() } {
            return Err("window_closed".to_string());
        }
        let own_pid = unsafe { GetCurrentProcessId() };
        let pid = window_pid(hwnd);
        if pid == 0 || pid == own_pid {
            return Err("cannot_split_own_window".to_string());
        }
        if is_process_elevated(pid) {
            return Err("elevated_window".to_string());
        }

        if mode == WindowPlaceMode::Maximize {
            unsafe {
                crate::window_layouts::restore_window_for_layout(hwnd, true);
                let _ = ShowWindowAsync(hwnd, SW_MAXIMIZE);
            }
            let _ = focus_live_window(hwnd_raw);
            return Ok(());
        }

        let monitors = collect_work_monitors();
        let hmon = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) }.0 as isize;
        let target_mon = monitors
            .iter()
            .find(|m| m.hmonitor == hmon)
            .or_else(|| monitors.iter().find(|m| m.is_primary))
            .or_else(|| monitors.first())
            .ok_or_else(|| "no_monitor".to_string())?;

        let rel = if mode == WindowPlaceMode::LeftHalf {
            (0.0, 0.0, 0.5, 1.0)
        } else {
            (0.5, 0.0, 0.5, 1.0)
        };
        let zero_r = RectI32 {
            left: 0,
            top: 0,
            right: 100,
            bottom: 100,
        };

        unsafe {
            crate::window_layouts::restore_window_for_layout(hwnd, false);
            let (win_r, ext_r) = get_window_rects(hwnd).unwrap_or((zero_r, zero_r));
            let (tx, ty, tw, th) =
                target_window_rect_with_dwm_insets(rel, target_mon.rc_work, win_r, ext_r);
            if let Err(err) = SetWindowPos(
                hwnd,
                HWND_TOP,
                tx,
                ty,
                tw,
                th,
                SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
            ) && err.code() == ERROR_ACCESS_DENIED.to_hresult()
            {
                return Err("elevated_window".to_string());
            }
        }

        std::thread::sleep(Duration::from_millis(60));
        let work_w = (target_mon.rc_work.right - target_mon.rc_work.left).max(1) as f64;
        unsafe {
            if IsWindow(hwnd).as_bool()
                && IsWindowVisible(hwnd).as_bool()
                && let Some((win_r, ext_r)) = get_window_rects(hwnd)
            {
                let desired_l = target_mon.rc_work.left + (rel.0 * work_w).round() as i32;
                let desired_r =
                    target_mon.rc_work.left + ((rel.0 + rel.2) * work_w).round() as i32;
                let err_px = (ext_r.left - desired_l)
                    .abs()
                    .max((ext_r.top - target_mon.rc_work.top).abs())
                    .max((ext_r.right - desired_r).abs())
                    .max((ext_r.bottom - target_mon.rc_work.bottom).abs());
                if err_px > 3 {
                    let (fx, fy, fw, fh) =
                        target_window_rect_with_dwm_insets(rel, target_mon.rc_work, win_r, ext_r);
                    let _ = SetWindowPos(
                        hwnd,
                        HWND_TOP,
                        fx,
                        fy,
                        fw,
                        fh,
                        SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
                    );
                }
            }
        }

        let _ = focus_live_window(hwnd_raw);
        Ok(())
    }

    pub fn close_live_window(hwnd_raw: isize) -> Result<bool, String> {
        if hwnd_raw == 0 {
            return Ok(false);
        }
        let hwnd = HWND(hwnd_raw as *mut c_void);
        if !unsafe { IsWindow(hwnd).as_bool() } {
            return Ok(false);
        }
        let pid = window_pid(hwnd);
        if pid == 0 || pid == unsafe { GetCurrentProcessId() } {
            return Err("invalid_window".to_string());
        }
        if is_process_elevated(pid) {
            return Err("elevated_window".to_string());
        }
        unsafe { PostMessageW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0)) }
            .map(|()| true)
            .map_err(|_| "elevated_window".to_string())
    }

    pub fn minimize_live_window(hwnd_raw: isize) -> Result<bool, String> {
        if hwnd_raw == 0 {
            return Ok(false);
        }
        let hwnd = HWND(hwnd_raw as *mut c_void);
        if !unsafe { IsWindow(hwnd).as_bool() } {
            return Ok(false);
        }
        let pid = window_pid(hwnd);
        if pid == 0 || pid == unsafe { GetCurrentProcessId() } {
            return Err("invalid_window".to_string());
        }
        if is_process_elevated(pid) {
            return Err("elevated_window".to_string());
        }
        unsafe {
            let _ = ShowWindowAsync(hwnd, SW_MINIMIZE);
        }
        Ok(true)
    }

    pub fn sweep_background_windows() -> usize {
        let active_hwnd = crate::quick_capture::last_external_hwnd();
        let mru = get_mru_hwnds();
        let candidates = collect_sweep_candidates();
        let to_sweep = select_windows_to_sweep(&candidates, active_hwnd, &mru);
        for &h in &to_sweep {
            let hwnd = HWND(h as *mut c_void);
            unsafe {
                let _ = ShowWindowAsync(hwnd, SW_MINIMIZE);
            }
        }
        let count = to_sweep.len();
        if count > 0
            && let Ok(mut slot) = swept_slot().lock()
        {
            *slot = to_sweep;
        }
        count
    }

    pub fn undo_sweep_windows() -> usize {
        let hwnds = swept_slot()
            .lock()
            .map(|mut s| std::mem::take(&mut *s))
            .unwrap_or_default();
        let mut restored = 0usize;
        for h in hwnds {
            let hwnd = HWND(h as *mut c_void);
            unsafe {
                if IsWindow(hwnd).as_bool() && IsIconic(hwnd).as_bool() {
                    let _ = ShowWindowAsync(hwnd, SW_RESTORE);
                    restored += 1;
                }
            }
        }
        restored
    }
}

#[cfg(not(windows))]
mod win_switch {
    use super::{LiveWindowsPayload, PocketWindowBinding};

    pub fn record_swept_hwnds(_hwnds: Vec<isize>) {}
    pub fn init_pocket_from_settings(_app: &tauri::AppHandle) {}
    pub fn get_pocket_window() -> Option<PocketWindowBinding> {
        None
    }
    pub fn set_pocket_window(
        _app: &tauri::AppHandle,
        _hwnd_raw: isize,
    ) -> Result<PocketWindowBinding, String> {
        Err("windows_only".to_string())
    }
    pub fn clear_pocket_window(_app: &tauri::AppHandle) -> Result<(), String> {
        Ok(())
    }
    pub fn toggle_pocket_window_for_hotkey(_app: &tauri::AppHandle) -> Result<String, String> {
        Err("windows_only".to_string())
    }
    pub fn list_live_windows(_app: &tauri::AppHandle) -> LiveWindowsPayload {
        LiveWindowsPayload::default()
    }
    pub fn focus_live_window(_hwnd_raw: isize) -> Result<(), String> {
        Err("windows_only".to_string())
    }
    pub fn snap_side_by_side(_left_raw: isize, _right_raw: isize) -> Result<(), String> {
        Err("windows_only".to_string())
    }
    pub fn place_single_window(
        _hwnd_raw: isize,
        _mode: super::WindowPlaceMode,
        _active_raw: isize,
    ) -> Result<(), String> {
        Err("windows_only".to_string())
    }
    pub fn close_live_window(_hwnd_raw: isize) -> Result<bool, String> {
        Err("windows_only".to_string())
    }
    pub fn minimize_live_window(_hwnd_raw: isize) -> Result<bool, String> {
        Err("windows_only".to_string())
    }
    pub fn sweep_background_windows() -> usize {
        0
    }
    pub fn undo_sweep_windows() -> usize {
        0
    }
}

#[tauri::command]
pub async fn list_live_windows(app: tauri::AppHandle) -> Result<LiveWindowsPayload, String> {
    tauri::async_runtime::spawn_blocking(move || win_switch::list_live_windows(&app))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn focus_live_window(app: tauri::AppHandle, hwnd: isize) -> Result<(), String> {
    crate::quick_capture::hide_for_window_action(&app);
    win_switch::focus_live_window(hwnd)
}

#[tauri::command]
pub async fn snap_window_side_by_side(
    app: tauri::AppHandle,
    target_hwnd: isize,
) -> Result<(), String> {
    let left_hwnd = crate::quick_capture::last_external_hwnd();
    validate_side_by_side_pair(left_hwnd, target_hwnd).map_err(str::to_string)?;
    crate::quick_capture::hide_for_window_action(&app);
    tauri::async_runtime::spawn_blocking(move || {
        win_switch::snap_side_by_side(left_hwnd, target_hwnd)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn place_live_window(
    app: tauri::AppHandle,
    target_hwnd: isize,
    mode: String,
) -> Result<(), String> {
    let parsed_mode =
        parse_window_place_mode(&mode).ok_or_else(|| "invalid_place_mode".to_string())?;
    let active_hwnd = crate::quick_capture::last_external_hwnd();
    crate::quick_capture::hide_for_window_action(&app);
    tauri::async_runtime::spawn_blocking(move || {
        win_switch::place_single_window(target_hwnd, parsed_mode, active_hwnd)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn close_live_window(hwnd: isize) -> Result<bool, String> {
    win_switch::close_live_window(hwnd)
}

#[tauri::command]
pub fn minimize_live_window(hwnd: isize) -> Result<bool, String> {
    win_switch::minimize_live_window(hwnd)
}

#[tauri::command]
pub fn sweep_background_windows() -> Result<usize, String> {
    Ok(win_switch::sweep_background_windows())
}

#[tauri::command]
pub fn undo_sweep_windows() -> Result<usize, String> {
    Ok(win_switch::undo_sweep_windows())
}

pub fn init_pocket_from_settings(app: &tauri::AppHandle) {
    win_switch::init_pocket_from_settings(app);
}

pub fn record_swept_hwnds(hwnds: Vec<isize>) {
    win_switch::record_swept_hwnds(hwnds);
}

pub fn toggle_pocket_window_for_hotkey(app: &tauri::AppHandle) -> Result<String, String> {
    win_switch::toggle_pocket_window_for_hotkey(app)
}

#[tauri::command]
pub fn get_pocket_window() -> Option<PocketWindowBinding> {
    win_switch::get_pocket_window()
}

#[tauri::command]
pub fn set_pocket_window(
    app: tauri::AppHandle,
    hwnd: isize,
) -> Result<PocketWindowBinding, String> {
    win_switch::set_pocket_window(&app, hwnd)
}

#[tauri::command]
pub fn clear_pocket_window(app: tauri::AppHandle) -> Result<(), String> {
    win_switch::clear_pocket_window(&app)
}

#[tauri::command]
pub async fn toggle_pocket_window(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || win_switch::toggle_pocket_window_for_hotkey(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::{
        decide_pocket_toggle, match_pocket_fallback_hwnd, parse_window_display_label,
        select_windows_to_sweep, validate_side_by_side_pair, PocketMatchCandidate,
        PocketToggleAction, PocketWindowBinding, SweepCandidate,
    };
    use crate::window_manager::RectI32;

    #[test]
    fn parse_window_display_label_extracts_project_doc_and_explorer_folder() {
        let code = parse_window_display_label(
            "window_switcher.rs - slate - Visual Studio Code",
            "Code.exe",
            None,
        );
        assert_eq!(code.primary, "window_switcher.rs - slate");
        assert_eq!(code.app_name, "VS Code");

        let opera = parse_window_display_label("GitHub - Opera", "opera.exe", None);
        assert_eq!(opera.primary, "GitHub");
        assert_eq!(opera.app_name, "Opera");

        let word = parse_window_display_label("Отчёт_Q4.docx — Microsoft Word", "WINWORD.EXE", None);
        assert_eq!(word.primary, "Отчёт_Q4.docx");
        assert_eq!(word.app_name, "Word");

        let dir = parse_window_display_label(
            "Чертежи",
            "explorer.exe",
            Some(r"D:\Work\Чертежи\"),
        );
        assert_eq!(dir.primary, "Чертежи");
        assert_eq!(dir.app_name, "Explorer");

        let root = parse_window_display_label("Local Disk (D:)", "explorer.exe", Some(r"D:\"));
        assert_eq!(root.primary, r"D:\");
        assert_eq!(root.app_name, "Explorer");
    }

    #[test]
    fn select_windows_to_sweep_preserves_split_and_mru_pair_and_skips_topmost_admin() {
        let full = RectI32 {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        };
        let left_half = RectI32 {
            left: 0,
            top: 0,
            right: 960,
            bottom: 1040,
        };
        let right_half = RectI32 {
            left: 960,
            top: 0,
            right: 1920,
            bottom: 1040,
        };

        // Case 1: active window maximized -> keep top-2 MRU pair (1, 2), sweep 3, skip minimized/topmost/admin.
        let max_case = vec![
            SweepCandidate { hwnd: 1, rect: full, monitor_id: 1, is_minimized: false, is_topmost: false, is_elevated: false },
            SweepCandidate { hwnd: 2, rect: full, monitor_id: 1, is_minimized: false, is_topmost: false, is_elevated: false },
            SweepCandidate { hwnd: 3, rect: full, monitor_id: 1, is_minimized: false, is_topmost: false, is_elevated: false },
            SweepCandidate { hwnd: 4, rect: full, monitor_id: 1, is_minimized: true, is_topmost: false, is_elevated: false },
            SweepCandidate { hwnd: 5, rect: full, monitor_id: 1, is_minimized: false, is_topmost: true, is_elevated: false },
            SweepCandidate { hwnd: 6, rect: full, monitor_id: 1, is_minimized: false, is_topmost: false, is_elevated: true },
        ];
        assert_eq!(select_windows_to_sweep(&max_case, 1, &[1, 2, 3]), vec![3]);

        // Case 2: active window in left half, companion in right half -> keep both halves, sweep 30 behind them.
        let split_case = vec![
            SweepCandidate { hwnd: 10, rect: left_half, monitor_id: 1, is_minimized: false, is_topmost: false, is_elevated: false },
            SweepCandidate { hwnd: 20, rect: right_half, monitor_id: 1, is_minimized: false, is_topmost: false, is_elevated: false },
            SweepCandidate { hwnd: 30, rect: full, monitor_id: 1, is_minimized: false, is_topmost: false, is_elevated: false },
        ];
        assert_eq!(select_windows_to_sweep(&split_case, 10, &[10, 30, 20]), vec![30]);
    }

    #[test]
    fn self_split_guard_rejects_same_or_zero_hwnd() {
        assert_eq!(validate_side_by_side_pair(0, 20), Err("cannot_split_same_window"));
        assert_eq!(validate_side_by_side_pair(10, 0), Err("cannot_split_same_window"));
        assert_eq!(validate_side_by_side_pair(10, 10), Err("cannot_split_same_window"));
        assert!(validate_side_by_side_pair(10, 20).is_ok());
    }

    #[test]
    fn pocket_toggle_state_machine_summon_dismiss_focus_loss_and_dead_prev() {
        // Unavailable when closed
        assert_eq!(
            decide_pocket_toggle(None, 100, false, 0, false),
            PocketToggleAction::Unavailable
        );
        // Summon from external app saves prev_hwnd
        assert_eq!(
            decide_pocket_toggle(Some(500), 100, false, 0, false),
            PocketToggleAction::Summon {
                pocket_hwnd: 500,
                new_prev_hwnd: Some(100),
            }
        );
        // Dismiss when pocket window is ACTUALLY foreground and prev is valid external
        assert_eq!(
            decide_pocket_toggle(Some(500), 500, false, 100, true),
            PocketToggleAction::Dismiss {
                pocket_hwnd: 500,
                restore_hwnd: Some(100),
            }
        );
        // Dismiss when prev closed/invalid -> minimize without restoring
        assert_eq!(
            decide_pocket_toggle(Some(500), 500, false, 100, false),
            PocketToggleAction::Dismiss {
                pocket_hwnd: 500,
                restore_hwnd: None,
            }
        );
        // User clicked another window (200) -> next Alt+Q MUST re-summon and update prev to 200
        assert_eq!(
            decide_pocket_toggle(Some(500), 200, false, 100, true),
            PocketToggleAction::Summon {
                pocket_hwnd: 500,
                new_prev_hwnd: Some(200),
            }
        );
        // Foreground is Slate's own window -> summon without saving own HWND as prev
        assert_eq!(
            decide_pocket_toggle(Some(500), 999, true, 100, true),
            PocketToggleAction::Summon {
                pocket_hwnd: 500,
                new_prev_hwnd: None,
            }
        );
    }

    #[test]
    fn pocket_fallback_matches_aumid_exe_path_and_class_priority() {
        let binding = PocketWindowBinding {
            hwnd: 0,
            exe_name: "Telegram.exe".to_string(),
            exe_path: Some(r"C:\Users\Me\Telegram\Telegram.exe".to_string()),
            title: "Saved".to_string(),
            aumid: Some("Telegram.TelegramDesktop".to_string()),
            class_name: Some("Qt5152QWindowIcon".to_string()),
        };
        let cands = vec![
            PocketMatchCandidate {
                hwnd: 1,
                exe_name: "Telegram.exe".to_string(),
                exe_path: Some(r"D:\Other\Telegram.exe".to_string()),
                aumid: None,
                class_name: "Other".to_string(),
            },
            PocketMatchCandidate {
                hwnd: 2,
                exe_name: "Telegram.exe".to_string(),
                exe_path: Some(r"c:\users\me\telegram\telegram.exe".to_string()),
                aumid: None,
                class_name: "Other".to_string(),
            },
            PocketMatchCandidate {
                hwnd: 3,
                exe_name: "Other.exe".to_string(),
                exe_path: None,
                aumid: Some("telegram.telegramdesktop".to_string()),
                class_name: "App".to_string(),
            },
        ];
        // AUMID wins first
        assert_eq!(match_pocket_fallback_hwnd(&binding, &cands), Some(3));
        // Without AUMID match, normalized exe_path wins next
        let no_aumid = PocketWindowBinding {
            aumid: None,
            ..binding.clone()
        };
        assert_eq!(match_pocket_fallback_hwnd(&no_aumid, &cands[..2]), Some(2));
        // Without exe_path, exe_name + class_name fallback matches
        let exe_only = PocketWindowBinding {
            aumid: None,
            exe_path: None,
            class_name: Some("Qt5152QWindowIcon".to_string()),
            ..binding
        };
        assert_eq!(match_pocket_fallback_hwnd(&exe_only, &cands[..2]), Some(1));
    }

    #[test]
    fn parse_window_place_mode_covers_all_snap_directions() {
        use super::{parse_window_place_mode, WindowPlaceMode};

        assert_eq!(parse_window_place_mode("left"), Some(WindowPlaceMode::LeftHalf));
        assert_eq!(parse_window_place_mode("RIGHT_HALF"), Some(WindowPlaceMode::RightHalf));
        assert_eq!(parse_window_place_mode("maximize"), Some(WindowPlaceMode::Maximize));
        assert_eq!(parse_window_place_mode("pair"), Some(WindowPlaceMode::PairWithActive));
        assert_eq!(parse_window_place_mode("50/50"), Some(WindowPlaceMode::PairWithActive));
        assert_eq!(parse_window_place_mode("unknown"), None);
    }
}
