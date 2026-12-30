use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::Manager;

use crate::audio_diagnostics::{collect_audio_diagnostics_snapshot, read_windows_build_string, AudioDiagnosticsSnapshot};
use crate::games::{get_epic_scan_diagnostics, EpicScanDiagnostics};
use crate::hotkeys::{get_hotkey_statuses, HotkeyStatus};
use crate::storage::{get_storage_diagnostics, StorageDiagnostics};

pub const MAX_FLIGHT_EVENTS: usize = 400;
pub const MAX_LOG_FILE_BYTES: u64 = 1_536 * 1024;
pub const COMPACT_REPORT_MAX_BYTES: usize = 32 * 1024;
pub const COMPACT_MAX_EVENTS: usize = 60;
const FULL_LOG_TAIL_BYTES: usize = 256 * 1024;
const LOG_FILENAME: &str = "diagnostics.log";
const LOG_OLD_FILENAME: &str = "diagnostics.log.old";
const MAX_MESSAGE_LEN: usize = 420;

static PROCESS_START: OnceLock<Instant> = OnceLock::new();
static PANIC_HOOK_INSTALLED: OnceLock<()> = OnceLock::new();
static FLIGHT_RECORDER: OnceLock<Mutex<FlightRecorderState>> = OnceLock::new();

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlightEvent {
    pub ts_utc: String,
    pub level: String,
    pub category: String,
    pub message: String,
}

#[derive(Default)]
struct FlightRecorderState {
    events: VecDeque<FlightEvent>,
    log_path: Option<PathBuf>,
    marker_count: u64,
}

fn recorder() -> &'static Mutex<FlightRecorderState> {
    FLIGHT_RECORDER.get_or_init(|| Mutex::new(FlightRecorderState::default()))
}

pub fn mark_process_started() {
    let _ = PROCESS_START.get_or_init(Instant::now);
}

// Howard Hinnant civil-from-days algorithm: pure Rust UTC formatting without chrono.
fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64 + era * 400) as i32;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

fn current_utc_parts() -> (i32, u32, u32, u64, u64, u64, u32) {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = dur.as_secs();
    let millis = dur.subsec_millis();
    let days = (total_secs / 86_400) as i64;
    let rem = total_secs % 86_400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    let (year, month, day) = civil_from_days(days);
    (year, month, day, hour, min, sec, millis)
}

pub fn format_utc_now() -> String {
    let (y, mo, d, h, mi, s, ms) = current_utc_parts();
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{ms:03}Z")
}

fn format_utc_compact_filename() -> String {
    let (y, mo, d, h, mi, s, _) = current_utc_parts();
    format!("slate-diagnostics-{y:04}{mo:02}{d:02}-{h:02}{mi:02}{s:02}Z.txt")
}

pub fn format_hresult_code(hr: i32) -> String {
    let u = hr as u32;
    let label = match u {
        0x8889_000A => Some("AUDCLNT_E_DEVICE_IN_USE"),
        0x8889_0004 => Some("AUDCLNT_E_DEVICE_INVALIDATED"),
        0x8889_0008 => Some("AUDCLNT_E_UNSUPPORTED_FORMAT"),
        0x8889_000F => Some("AUDCLNT_E_ENDPOINT_CREATE_FAILED"),
        0x8889_0017 => Some("AUDCLNT_E_CPUUSAGE_EXCEEDED"),
        0x8889_0026 => Some("AUDCLNT_E_SERVICE_NOT_RUNNING"),
        0x8007_0005 => Some("E_ACCESSDENIED"),
        0x8007_0490 => Some("ERROR_NOT_FOUND"),
        0x8001_0106 => Some("RPC_E_CHANGED_MODE"),
        0x8004_01F0 => Some("CO_E_NOTINITIALIZED"),
        _ => None,
    };
    match label {
        Some(name) => format!("0x{u:08X} ({name})"),
        None => format!("0x{u:08X}"),
    }
}

fn is_ascii_boundary(b: Option<u8>) -> bool {
    match b {
        None => true,
        Some(c) => !c.is_ascii_alphanumeric(),
    }
}

fn mask_users_paths(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        // Match `<Drive>:\Users\<name>`, `<Drive>:/Users/<name>`, or `<Drive>:\\Users\\<name>`.
        if i + 9 <= bytes.len()
            && bytes[i].is_ascii_alphabetic()
            && bytes[i + 1] == b':'
            && is_ascii_boundary(if i == 0 { None } else { Some(bytes[i - 1]) })
        {
            let rest = &input[i + 2..];
            let matched = if let Some(after) = strip_users_prefix_ci(rest, "\\\\Users\\\\") {
                Some(("\\\\Users\\\\", after, "\\\\"))
            } else if let Some(after) = strip_users_prefix_ci(rest, "\\Users\\") {
                Some(("\\Users\\", after, "\\"))
            } else if let Some(after) = strip_users_prefix_ci(rest, "/Users/") {
                Some(("/Users/", after, "/"))
            } else {
                None
            };

            if let Some((prefix, after_start, sep)) = matched {
                let seg_end = after_start
                    .find(|c: char| matches!(c, '\\' | '/' | '"' | '\'' | ' ' | '\t' | '\r' | '\n' | ',' | ';' | ')' | ']' | '}'))
                    .unwrap_or(after_start.len());
                if seg_end > 0 {
                    let seg = &after_start[..seg_end];
                    out.push(bytes[i] as char);
                    out.push(':');
                    out.push_str(&rest[..prefix.len()]);
                    if seg.eq_ignore_ascii_case("Public") || seg.eq_ignore_ascii_case("Default") {
                        out.push_str(seg);
                    } else {
                        out.push_str("<USER>");
                    }
                    let consumed = 2 + prefix.len() + seg_end;
                    i += consumed;
                    let _ = sep;
                    continue;
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn strip_users_prefix_ci<'a>(text: &'a str, needle: &str) -> Option<&'a str> {
    if text.len() < needle.len() || !text.is_char_boundary(needle.len()) {
        return None;
    }
    if text[..needle.len()].eq_ignore_ascii_case(needle) {
        Some(&text[needle.len()..])
    } else {
        None
    }
}

fn mask_exact_username_ci(input: &str, username: &str) -> String {
    let user = username.trim();
    if user.len() < 2 || user.eq_ignore_ascii_case("user") || user.eq_ignore_ascii_case("admin") {
        return input.to_string();
    }
    let user_low = user.to_ascii_lowercase();
    let user_bytes = user_low.as_bytes();
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if i + user_bytes.len() <= bytes.len()
            && input.is_char_boundary(i)
            && input.is_char_boundary(i + user_bytes.len())
            && input[i..i + user_bytes.len()].eq_ignore_ascii_case(user)
        {
            let prev = if i == 0 { None } else { Some(bytes[i - 1]) };
            let next = bytes.get(i + user_bytes.len()).copied();
            if is_ascii_boundary(prev) && is_ascii_boundary(next) {
                out.push_str("<USER>");
                i += user_bytes.len();
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

pub fn sanitize_with_username(input: &str, username: Option<&str>) -> String {
    let masked = mask_users_paths(input);
    match username {
        Some(u) if !u.trim().is_empty() => mask_exact_username_ci(&masked, u),
        _ => masked,
    }
}

pub fn sanitize_diagnostics_text(input: &str) -> String {
    let username = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .ok();
    sanitize_with_username(input, username.as_deref())
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let suffix = "\n...[truncated]";
    if max_bytes <= suffix.len() {
        let mut end = max_bytes;
        while end > 0 && !s.is_char_boundary(end) {
            end -= 1;
        }
        return s[..end].to_string();
    }
    let mut end = max_bytes - suffix.len();
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = String::with_capacity(end + suffix.len());
    out.push_str(&s[..end]);
    out.push_str(suffix);
    out
}

fn push_event_to_ring(ring: &mut VecDeque<FlightEvent>, event: FlightEvent, limit: usize) {
    if limit == 0 {
        return;
    }
    while ring.len() >= limit {
        ring.pop_front();
    }
    ring.push_back(event);
}

fn normalize_single_line(raw: &str, max_len: usize) -> String {
    let collapsed: String = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.chars().count() <= max_len {
        return collapsed;
    }
    let truncated: String = collapsed.chars().take(max_len.saturating_sub(1)).collect();
    format!("{truncated}…")
}

fn append_line_with_rotation(log_path: &Path, line: &str) {
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let needs_rotate = fs::metadata(log_path)
        .map(|m| m.len() >= MAX_LOG_FILE_BYTES)
        .unwrap_or(false);
    if needs_rotate {
        let old_path = log_path.with_file_name(LOG_OLD_FILENAME);
        let _ = fs::remove_file(&old_path);
        let _ = fs::rename(log_path, &old_path);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(file, "{line}");
    }
}

pub fn init_flight_recorder(app: &tauri::AppHandle) {
    let dir = match crate::storage::active_data_dir(app) {
        Ok(d) => d,
        Err(_) => return,
    };
    let path = dir.join(LOG_FILENAME);
    if let Ok(mut guard) = recorder().lock() {
        guard.log_path = Some(path);
    }
}

pub fn record_event(level: &str, category: &str, message: impl AsRef<str>) {
    let clean_level = match level.trim().to_ascii_uppercase().as_str() {
        "ERROR" => "ERROR",
        "WARN" | "WARNING" => "WARN",
        "MARKER" => "MARKER",
        _ => "INFO",
    };
    let clean_cat = match category.trim().to_ascii_lowercase().as_str() {
        "audio" | "mic" | "epic" | "hotkey" | "bridge" | "pin" | "ocr" | "updater" | "ui"
        | "crash" => category.trim().to_ascii_lowercase(),
        _ => "ui".to_string(),
    };
    let sanitized = sanitize_diagnostics_text(&normalize_single_line(message.as_ref(), MAX_MESSAGE_LEN));
    let event = FlightEvent {
        ts_utc: format_utc_now(),
        level: clean_level.to_string(),
        category: clean_cat,
        message: sanitized,
    };
    let log_line = format!(
        "[{}] [{}] [{}] {}",
        event.ts_utc, event.level, event.category, event.message
    );
    let mut log_path_opt = None;
    if let Ok(mut guard) = recorder().lock() {
        if clean_level == "MARKER" {
            guard.marker_count = guard.marker_count.saturating_add(1);
        }
        push_event_to_ring(&mut guard.events, event, MAX_FLIGHT_EVENTS);
        log_path_opt = guard.log_path.clone();
    }
    if let Some(path) = log_path_opt {
        append_line_with_rotation(&path, &log_line);
    }
}

pub fn record_info(category: &str, message: impl AsRef<str>) {
    record_event("INFO", category, message);
}

pub fn record_warn(category: &str, message: impl AsRef<str>) {
    record_event("WARN", category, message);
}

pub fn record_error(category: &str, message: impl AsRef<str>) {
    record_event("ERROR", category, message);
}

pub fn record_marker(category: &str, message: impl AsRef<str>) {
    record_event("MARKER", category, message);
}

pub fn clear_flight_recorder() {
    if let Ok(mut guard) = recorder().lock() {
        guard.events.clear();
        guard.marker_count = 0;
    }
}

pub fn snapshot_flight_events() -> (Vec<FlightEvent>, usize, usize, u64, Option<PathBuf>) {
    if let Ok(guard) = recorder().lock() {
        let events: Vec<FlightEvent> = guard.events.iter().cloned().collect();
        let total = events.len();
        let errs = events.iter().filter(|e| e.level == "ERROR").count();
        let markers = guard.marker_count;
        let path = guard.log_path.clone();
        (events, total, errs, markers, path)
    } else {
        (Vec::new(), 0, 0, 0, None)
    }
}

pub fn install_panic_hook() {
    let _ = PANIC_HOOK_INSTALLED.get_or_init(|| {
        let default_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let loc = info
                .location()
                .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                .unwrap_or_else(|| "unknown".to_string());
            let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "non-string panic payload".to_string()
            };
            record_error("crash", format!("PANIC at {loc}: {payload}"));
            default_hook(info);
        }));
    });
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FrontendDiagnosticsMeta {
    pub webview2_version: Option<String>,
    pub startup_ms: Option<u64>,
    pub active_shell: Option<String>,
    pub modules_summary: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsInfo {
    pub app_version: String,
    pub os: String,
    pub arch: String,
    pub windows_build: String,
    pub uptime_secs: u64,
    pub open_windows: Vec<String>,
    pub storage: StorageDiagnostics,
    pub hotkeys: Vec<HotkeyStatus>,
    pub epic_scan: EpicScanDiagnostics,
    pub audio: AudioDiagnosticsSnapshot,
    pub flight_event_count: usize,
    pub flight_error_count: usize,
    pub flight_marker_count: u64,
    pub recent_flight_events: Vec<FlightEvent>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BugMarkerResult {
    pub ts_utc: String,
    pub summary: String,
    pub event_count: usize,
    pub marker_count: u64,
}

fn collect_open_windows(app: &tauri::AppHandle) -> Vec<String> {
    let mut labels: Vec<String> = app
        .webview_windows()
        .into_iter()
        .filter(|(_, w)| w.is_visible().unwrap_or(false))
        .map(|(label, _)| label)
        .collect();
    labels.sort();
    labels
}

#[cfg(test)]
pub fn build_diagnostics_info(
    uptime_secs: u64,
    storage: StorageDiagnostics,
    hotkeys: Vec<HotkeyStatus>,
    epic_scan: EpicScanDiagnostics,
) -> DiagnosticsInfo {
    DiagnosticsInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        windows_build: "Windows 11 (test)".to_string(),
        uptime_secs,
        open_windows: vec!["main".to_string()],
        storage,
        hotkeys,
        epic_scan,
        audio: AudioDiagnosticsSnapshot::default(),
        flight_event_count: 0,
        flight_error_count: 0,
        flight_marker_count: 0,
        recent_flight_events: Vec::new(),
    }
}

pub fn collect_diagnostics_snapshot_for_app(
    app: &tauri::AppHandle,
) -> (DiagnosticsInfo, Vec<FlightEvent>, Option<PathBuf>) {
    let uptime_secs = PROCESS_START
        .get()
        .map(|t| t.elapsed().as_secs())
        .unwrap_or(0);
    let storage = get_storage_diagnostics(app);
    let hotkeys = get_hotkey_statuses();
    let epic_scan = get_epic_scan_diagnostics();
    let windows_build = read_windows_build_string();
    let open_windows = collect_open_windows(app);
    let audio = collect_audio_diagnostics_snapshot();
    let (all_events, total, errs, markers, log_path) = snapshot_flight_events();
    let recent_flight_events: Vec<FlightEvent> = all_events.iter().rev().take(80).cloned().collect();

    let info = DiagnosticsInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        windows_build,
        uptime_secs,
        open_windows,
        storage,
        hotkeys,
        epic_scan,
        audio,
        flight_event_count: total,
        flight_error_count: errs,
        flight_marker_count: markers,
        recent_flight_events,
    };
    (info, all_events, log_path)
}

pub fn select_compact_events(events: &[FlightEvent], max_events: usize) -> Vec<FlightEvent> {
    if max_events == 0 || events.is_empty() {
        return Vec::new();
    }
    if events.len() <= max_events {
        return events.to_vec();
    }

    let is_priority = |e: &FlightEvent| matches!(e.level.as_str(), "MARKER" | "ERROR" | "WARN");
    let mut picked_indices: Vec<usize> = Vec::with_capacity(max_events);

    for (idx, ev) in events.iter().enumerate().rev() {
        if is_priority(ev) {
            picked_indices.push(idx);
            if picked_indices.len() >= max_events {
                break;
            }
        }
    }
    if picked_indices.len() < max_events {
        for (idx, ev) in events.iter().enumerate().rev() {
            if !is_priority(ev) {
                picked_indices.push(idx);
                if picked_indices.len() >= max_events {
                    break;
                }
            }
        }
    }
    picked_indices.sort_unstable();
    picked_indices
        .into_iter()
        .map(|i| events[i].clone())
        .collect()
}

fn fmt_endpoint(ep: &Option<crate::audio_diagnostics::AudioEndpointSnapshot>, fallback: &str) -> String {
    match ep {
        None => fallback.to_string(),
        Some(e) => {
            let vol = e.volume_pct.map(|v| format!("{v}%")).unwrap_or_else(|| "n/a".to_string());
            let mute = match e.muted {
                Some(true) => "muted",
                Some(false) => "live",
                None => "n/a",
            };
            let bt = if e.is_bluetooth_hfp { " [BT/HFP]" } else { "" };
            let err = e
                .error
                .as_deref()
                .map(|s| format!(" err={s}"))
                .unwrap_or_default();
            format!("{} [{}] vol={} {}{}{} ({})", e.name, e.state, vol, mute, bt, err, e.id_short)
        }
    }
}

fn format_report_body(
    info: &DiagnosticsInfo,
    frontend: Option<&FrontendDiagnosticsMeta>,
    events: &[FlightEvent],
    heading: &str,
) -> String {
    let mut lines = Vec::new();
    lines.push(heading.to_string());
    lines.push(format!(
        "Version: {} ({}/{})",
        info.app_version, info.os, info.arch
    ));
    lines.push(format!("OS Build: {}", info.windows_build));
    if let Some(fe) = frontend {
        if let Some(ref wv) = fe.webview2_version {
            lines.push(format!("WebView2: {wv}"));
        }
        if let Some(ms) = fe.startup_ms {
            lines.push(format!("Startup: {ms} ms"));
        }
        if let Some(ref sh) = fe.active_shell {
            lines.push(format!("Shell: {sh}"));
        }
        if let Some(ref mods) = fe.modules_summary {
            lines.push(format!("Modules: {mods}"));
        }
    }
    lines.push(format!("Uptime: {} s", info.uptime_secs));
    lines.push(format!(
        "Open windows ({}): {}",
        info.open_windows.len(),
        if info.open_windows.is_empty() {
            "(none)".to_string()
        } else {
            info.open_windows.join(", ")
        }
    ));
    lines.push(format!(
        "Storage: {}, {} B, backups={}, last={}",
        if info.storage.is_custom_dir {
            "sync"
        } else {
            "default"
        },
        info.storage.file_size_bytes,
        info.storage.backup_count,
        info.storage.last_backup_date.as_deref().unwrap_or("none")
    ));
    let mem = crate::memory_profiler::collect_memory_diagnostics();
    lines.push(format!(
        "Memory: total={:.1} MB (rust={:.1}, main_wv={:.1}, panels_wv={:.1}, gpu={:.1}, procs={})",
        mem.total_private_mb,
        mem.rust_mb,
        mem.webview_main_tree_mb,
        mem.webview_panels_tree_mb,
        mem.gpu_mb,
        mem.process_count
    ));

    lines.push(String::new());
    lines.push("Hotkeys:".to_string());
    if info.hotkeys.is_empty() {
        lines.push("  (none)".to_string());
    } else {
        for hk in &info.hotkeys {
            let err = hk
                .error
                .as_deref()
                .map(|e| format!(":{e}"))
                .unwrap_or_default();
            lines.push(format!(
                "  - {}: {} [{}{}]",
                hk.id,
                if hk.shortcut.is_empty() {
                    "(disabled)"
                } else {
                    &hk.shortcut
                },
                hk.status,
                err
            ));
        }
    }

    lines.push(String::new());
    lines.push("Epic Games Scanner:".to_string());
    lines.push(format!(
        "  Games: {}, .item={}, .dat={}, eglv2={}",
        info.epic_scan.games_found,
        info.epic_scan.item_files_found,
        info.epic_scan.dat_entries_found,
        info.epic_scan.eglv2_entries_found
    ));
    if !info.epic_scan.existing_manifest_dirs.is_empty() {
        lines.push(format!(
            "  Existing manifests: {}",
            info.epic_scan.existing_manifest_dirs.join(" | ")
        ));
    }
    if !info.epic_scan.existing_dat_paths.is_empty() {
        lines.push(format!(
            "  Existing .dat: {}",
            info.epic_scan.existing_dat_paths.join(" | ")
        ));
    }
    if !info.epic_scan.existing_eglv2_paths.is_empty() {
        lines.push(format!(
            "  Existing EGLv2: {}",
            info.epic_scan.existing_eglv2_paths.join(" | ")
        ));
    }
    if !info.epic_scan.skipped_reasons.is_empty() {
        lines.push(format!(
            "  Skipped: {}",
            info.epic_scan.skipped_reasons.join(", ")
        ));
    }

    lines.push(String::new());
    lines.push("Audio & Microphone Telemetry:".to_string());
    let au = &info.audio;
    lines.push(format!(
        "  Render (eConsole): {}",
        fmt_endpoint(&au.default_render_console, "(none)")
    ));
    lines.push(format!(
        "  Render (eCommunications): {}",
        fmt_endpoint(&au.default_render_comms, "(none)")
    ));
    if au.render_role_mismatch {
        lines.push("  WARNING: Render roles point to DIFFERENT devices".to_string());
    }
    lines.push(format!(
        "  Capture (eConsole): {}",
        fmt_endpoint(&au.default_capture_console, "(none)")
    ));
    lines.push(format!(
        "  Capture (eCommunications): {}",
        fmt_endpoint(&au.default_capture_comms, "(none)")
    ));
    if au.capture_role_mismatch {
        lines.push("  WARNING: Capture roles point to DIFFERENT microphones".to_string());
    }
    lines.push(format!(
        "  Mic Privacy (Registry): HKLM={}, HKCU={}, HKLM_NonPkg={}, HKCU_NonPkg={}, blocked={}",
        au.mic_privacy.hklm_global,
        au.mic_privacy.hkcu_global,
        au.mic_privacy.hklm_non_packaged,
        au.mic_privacy.hkcu_non_packaged,
        au.mic_privacy.effective_blocked
    ));
    lines.push(format!("  Capture devices ({}):", au.capture_devices.len()));
    if au.capture_devices.is_empty() {
        lines.push("    (none)".to_string());
    } else {
        for dev in &au.capture_devices {
            lines.push(format!("    - {}", fmt_endpoint(&Some(dev.clone()), "")));
        }
    }
    lines.push(format!("  Capture sessions ({}):", au.capture_sessions.len()));
    if au.capture_sessions.is_empty() {
        lines.push("    (none)".to_string());
    } else {
        for s in &au.capture_sessions {
            let m = match s.muted {
                Some(true) => " muted",
                Some(false) => " live",
                None => "",
            };
            lines.push(format!(
                "    - {} (pid={}, role={}) [{}]{}",
                s.process_name, s.pid, s.device_role, s.state, m
            ));
        }
    }
    if !au.errors.is_empty() {
        lines.push(format!("  Audio COM errors ({}):", au.errors.len()));
        for e in &au.errors {
            lines.push(format!("    ! {e}"));
        }
    }

    lines.push(String::new());
    lines.push(format!(
        "Flight Recorder ({} shown, {} total, {} errors, {} markers):",
        events.len(),
        info.flight_event_count,
        info.flight_error_count,
        info.flight_marker_count
    ));
    if events.is_empty() {
        lines.push("  (no events recorded)".to_string());
    } else {
        for ev in events {
            lines.push(format!(
                "  [{}] [{}] [{}] {}",
                ev.ts_utc, ev.level, ev.category, ev.message
            ));
        }
    }

    lines.join("\n")
}

pub fn format_compact_report_text(
    info: &DiagnosticsInfo,
    frontend: Option<&FrontendDiagnosticsMeta>,
    events: &[FlightEvent],
    max_bytes: usize,
) -> String {
    let selected = select_compact_events(events, COMPACT_MAX_EVENTS);
    let body = format_report_body(info, frontend, &selected, "Slate Diagnostics Report (Compact)");
    let sanitized = sanitize_diagnostics_text(&body);
    truncate_utf8_bytes(&sanitized, max_bytes)
}

pub fn build_compact_report_for_app(
    app: &tauri::AppHandle,
    frontend: Option<FrontendDiagnosticsMeta>,
) -> String {
    let (info, all_events, _) = collect_diagnostics_snapshot_for_app(app);
    format_compact_report_text(&info, frontend.as_ref(), &all_events, COMPACT_REPORT_MAX_BYTES)
}

fn read_file_tail_sanitized(path: &Path, max_bytes: usize) -> Option<String> {
    let data = fs::read(path).ok()?;
    if data.is_empty() {
        return None;
    }
    let slice = if data.len() > max_bytes {
        &data[data.len() - max_bytes..]
    } else {
        &data[..]
    };
    let text = String::from_utf8_lossy(slice);
    Some(sanitize_diagnostics_text(&text))
}

pub fn build_full_report_for_app(
    app: &tauri::AppHandle,
    frontend: Option<FrontendDiagnosticsMeta>,
) -> String {
    let (info, all_events, log_path) = collect_diagnostics_snapshot_for_app(app);
    let mut text = format_report_body(
        &info,
        frontend.as_ref(),
        &all_events,
        "Slate Diagnostics Report (Full)",
    );
    if let Some(path) = log_path {
        if let Some(tail) = read_file_tail_sanitized(&path, FULL_LOG_TAIL_BYTES) {
            text.push_str("\n\n=== Persisted diagnostics.log (tail) ===\n");
            text.push_str(&tail);
        }
    }
    sanitize_diagnostics_text(&text)
}

pub fn capture_bug_moment(
    app: &tauri::AppHandle,
    note: Option<&str>,
    show_toast: bool,
) -> BugMarkerResult {
    let audio = collect_audio_diagnostics_snapshot();
    let windows = collect_open_windows(app);
    let mic_con = audio
        .default_capture_console
        .as_ref()
        .map(|d| {
            format!(
                "{}({},{})",
                d.name,
                d.muted.map(|m| if m { "muted" } else { "live" }).unwrap_or("n/a"),
                d.volume_pct.map(|v| format!("{v}%")).unwrap_or_else(|| "n/a".to_string())
            )
        })
        .unwrap_or_else(|| "none".to_string());
    let mic_comms = audio
        .default_capture_comms
        .as_ref()
        .map(|d| d.name.as_str())
        .unwrap_or("none");
    let active_apps: Vec<String> = audio
        .capture_sessions
        .iter()
        .filter(|s| s.state == "Active")
        .map(|s| format!("{}({})", s.process_name, s.pid))
        .collect();
    let note_part = note
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("src={s} "))
        .unwrap_or_default();

    let summary = format!(
        "{note_part}BUG MARKER | mic_console={mic_con} | mic_comms={mic_comms} | mismatch={} | active_mic=[{}] | privacy_blocked={} | windows={}",
        audio.capture_role_mismatch,
        if active_apps.is_empty() {
            "none".to_string()
        } else {
            active_apps.join(",")
        },
        audio.mic_privacy.effective_blocked,
        windows.join(",")
    );
    record_marker("ui", &summary);

    let (_, event_count, _, marker_count, _) = snapshot_flight_events();
    if show_toast {
        crate::island::push_diagnostics_marker_toast(app);
    }
    BugMarkerResult {
        ts_utc: format_utc_now(),
        summary: sanitize_diagnostics_text(&summary),
        event_count,
        marker_count,
    }
}

#[tauri::command]
pub async fn diagnostics_get_info(app: tauri::AppHandle) -> Result<DiagnosticsInfo, String> {
    tauri::async_runtime::spawn_blocking(move || collect_diagnostics_snapshot_for_app(&app).0)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn diagnostics_get_compact_report(
    app: tauri::AppHandle,
    frontend: Option<FrontendDiagnosticsMeta>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || build_compact_report_for_app(&app, frontend))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn diagnostics_save_full_log(
    app: tauri::AppHandle,
    frontend: Option<FrontendDiagnosticsMeta>,
) -> Result<Option<String>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let title = match lang.as_str() {
        "uk" => "Зберегти повний діагностичний лог",
        "ru" => "Сохранить полный диагностический лог",
        _ => "Save full diagnostics log",
    };
    let default_name = format_utc_compact_filename();
    let parent_win = app.get_webview_window("main");
    let target = crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(
            rfd::FileDialog::new()
                .set_title(title)
                .set_file_name(&default_name)
                .add_filter("Text log", &["txt"]),
            parent_win.as_ref(),
        )
        .save_file()
    })
    .await?;

    let Some(path) = target else {
        return Ok(None);
    };
    let content = tauri::async_runtime::spawn_blocking(move || build_full_report_for_app(&app, frontend))
        .await
        .map_err(|e| e.to_string())?;
    fs::write(&path, content.as_bytes())
        .map_err(|e| format!("Failed to save diagnostics log: {e}"))?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("diagnostics.txt")
        .to_string();
    Ok(Some(name))
}

#[tauri::command]
pub fn diagnostics_log_frontend_error(
    window_label: String,
    source: String,
    message: String,
    stack: Option<String>,
) -> Result<(), String> {
    let win = normalize_single_line(&window_label, 32);
    let src = normalize_single_line(&source, 60);
    let msg = normalize_single_line(&message, 220);
    let tail = stack
        .as_deref()
        .map(|s| normalize_single_line(s, 140))
        .filter(|s| !s.is_empty())
        .map(|s| format!(" | stack: {s}"))
        .unwrap_or_default();
    record_error("ui", format!("[{win}] {src}: {msg}{tail}"));
    Ok(())
}

#[tauri::command]
pub fn diagnostics_clear_events() -> Result<(), String> {
    clear_flight_recorder();
    Ok(())
}

#[tauri::command]
pub async fn mark_bug_moment(
    app: tauri::AppHandle,
    note: Option<String>,
    show_toast: Option<bool>,
) -> Result<BugMarkerResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        capture_bug_moment(&app, note.as_deref(), show_toast.unwrap_or(false))
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_storage() -> StorageDiagnostics {
        StorageDiagnostics {
            data_dir: r"C:\Users\Ivan\AppData\Roaming\Slate".to_string(),
            is_custom_dir: false,
            file_size_bytes: 2048,
            backup_count: 3,
            last_backup_date: Some("2026-12-27".to_string()),
        }
    }

    #[test]
    fn build_diagnostics_handles_empty_hotkeys() {
        let info = build_diagnostics_info(42, sample_storage(), Vec::new(), EpicScanDiagnostics::default());
        assert_eq!(info.app_version, env!("CARGO_PKG_VERSION"));
        assert_eq!(info.uptime_secs, 42);
        assert!(info.hotkeys.is_empty());
        assert_eq!(info.storage.backup_count, 3);
        let json = serde_json::to_string(&info).unwrap();
        assert!(json.contains("\"appVersion\""));
        assert!(json.contains("\"uptimeSecs\":42"));
    }

    #[test]
    fn build_diagnostics_preserves_mixed_hotkey_statuses() {
        let hotkeys = vec![
            HotkeyStatus {
                id: "toggleMain".to_string(),
                shortcut: "Control+Alt+S".to_string(),
                status: "ok".to_string(),
                error: None,
            },
            HotkeyStatus {
                id: "screenPin".to_string(),
                shortcut: String::new(),
                status: "disabled".to_string(),
                error: None,
            },
            HotkeyStatus {
                id: "quickCapture".to_string(),
                shortcut: "Alt+Space".to_string(),
                status: "error".to_string(),
                error: Some("conflict".to_string()),
            },
        ];
        let info = build_diagnostics_info(120, sample_storage(), hotkeys, EpicScanDiagnostics::default());
        assert_eq!(info.hotkeys.len(), 3);
        assert_eq!(info.hotkeys[0].status, "ok");
        assert_eq!(info.hotkeys[1].status, "disabled");
        assert_eq!(info.hotkeys[2].status, "error");
        assert_eq!(info.hotkeys[2].error.as_deref(), Some("conflict"));
    }

    #[test]
    fn flight_ring_respects_limit_and_order() {
        let mut ring = VecDeque::new();
        for i in 0..5 {
            push_event_to_ring(
                &mut ring,
                FlightEvent {
                    ts_utc: format!("t{i}"),
                    level: "INFO".to_string(),
                    category: "ui".to_string(),
                    message: format!("msg-{i}"),
                },
                3,
            );
        }
        assert_eq!(ring.len(), 3);
        let msgs: Vec<&str> = ring.iter().map(|e| e.message.as_str()).collect();
        assert_eq!(msgs, vec!["msg-2", "msg-3", "msg-4"]);
    }

    #[test]
    fn sanitizer_masks_windows_user_paths_and_username() {
        let raw = r#"Failed at C:\Users\Ivan\AppData\Local\Slate and c:/users/Alice/docs plus D:\\Users\\Bob\\x.log for user Ivan."#;
        let masked = sanitize_with_username(raw, Some("Ivan"));
        assert!(masked.contains(r"C:\Users\<USER>\AppData\Local\Slate"), "got: {masked}");
        assert!(masked.contains("c:/users/<USER>/docs"), "got: {masked}");
        assert!(masked.contains(r"D:\\Users\\<USER>\\x.log"), "got: {masked}");
        assert!(!masked.contains("Ivan"), "got: {masked}");
        assert!(!masked.contains("Alice"), "got: {masked}");
        assert!(!masked.contains("Bob"), "got: {masked}");
        assert!(masked.contains("for user <USER>."), "got: {masked}");
    }

    #[test]
    fn compact_report_respects_size_limit_and_prioritizes_markers() {
        let mut info = build_diagnostics_info(10, sample_storage(), Vec::new(), EpicScanDiagnostics::default());
        let mut events = Vec::new();
        events.push(FlightEvent {
            ts_utc: "2026-12-28T10:00:00.000Z".to_string(),
            level: "MARKER".to_string(),
            category: "mic".to_string(),
            message: "BUG MARKER IMPORTANT".to_string(),
        });
        for i in 0..120 {
            events.push(FlightEvent {
                ts_utc: format!("2026-12-28T10:01:{:02}.000Z", i % 60),
                level: "INFO".to_string(),
                category: "audio".to_string(),
                message: format!("noise-{i} {}", "x".repeat(400)),
            });
        }
        info.flight_event_count = events.len();
        info.flight_marker_count = 1;

        let report = format_compact_report_text(&info, None, &events, COMPACT_REPORT_MAX_BYTES);
        assert!(report.len() <= COMPACT_REPORT_MAX_BYTES);
        assert!(report.contains("BUG MARKER IMPORTANT"));

        let tiny = format_compact_report_text(&info, None, &events, 512);
        assert!(tiny.len() <= 512);
        assert!(tiny.ends_with("...[truncated]"));
    }

    #[test]
    fn format_hresult_names_known_wasapi_errors() {
        assert!(format_hresult_code(0x8889_000Au32 as i32).contains("AUDCLNT_E_DEVICE_IN_USE"));
        assert!(format_hresult_code(0x8889_0004u32 as i32).contains("AUDCLNT_E_DEVICE_INVALIDATED"));
        assert!(format_hresult_code(0x8007_0005u32 as i32).contains("E_ACCESSDENIED"));
        assert_eq!(format_hresult_code(0x1234_5678), "0x12345678");
    }
}
