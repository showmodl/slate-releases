//! Event-driven Windows notification interceptor for Dynamic Island (0% idle CPU).
//! Uses `SetWinEventHook(EVENT_OBJECT_SHOW)` inside a blocking `GetMessageW` loop with zero timers.

use crate::settings::{
    normalize_blocked_sources_list, normalize_notification_source_key, save_settings_atomic,
    AppSettings, SettingsState,
};
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, HashMap};
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

const DEDUP_WINDOW: Duration = Duration::from_millis(2500);
static CAPTURE_ENABLED: AtomicBool = AtomicBool::new(true);
static SYS_NOTIF_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemNotificationPayload {
    pub id: String,
    pub source: String,
    pub source_key: String,
    pub title: String,
    pub body: String,
    pub icon_data_url: Option<String>,
    pub media_data_url: Option<String>,
    pub media_kind: Option<String>,
    pub timestamp_ms: u64,
}

#[derive(Default)]
pub struct NotificationDeduper {
    recent: HashMap<u64, Instant>,
}

impl NotificationDeduper {
    pub fn is_duplicate_and_record(
        &mut self,
        source_key: &str,
        title: &str,
        body: &str,
        now: Instant,
    ) -> bool {
        self.recent
            .retain(|_, ts| now.saturating_duration_since(*ts) < DEDUP_WINDOW);
        let mut hasher = DefaultHasher::new();
        source_key.trim().to_lowercase().hash(&mut hasher);
        title.trim().hash(&mut hasher);
        body.trim().hash(&mut hasher);
        let hash = hasher.finish();
        if let Some(prev) = self.recent.get(&hash) {
            if now.saturating_duration_since(*prev) < DEDUP_WINDOW {
                return true;
            }
        }
        self.recent.insert(hash, now);
        false
    }
}

#[derive(Default)]
pub struct NotificationHistoryState {
    seen_sources: Mutex<BTreeMap<String, String>>,
    deduper: Mutex<NotificationDeduper>,
}

impl NotificationHistoryState {
    pub fn record_seen_source(&self, source_key: &str, display_name: &str) -> bool {
        let key = source_key.trim().to_lowercase();
        if key.is_empty() {
            return false;
        }
        let clean_name = display_name.trim();
        let Ok(mut map) = self.seen_sources.lock() else {
            return false;
        };
        if map.contains_key(&key) {
            false
        } else {
            map.insert(
                key,
                if clean_name.is_empty() {
                    display_name_from_key(source_key)
                } else {
                    clean_name.to_string()
                },
            );
            true
        }
    }

    fn seed_from_blocked(&self, blocked: &[String]) {
        for key in blocked {
            self.record_seen_source(key, &display_name_from_key(key));
        }
    }

    pub fn list_sources(&self, blocked: &[String]) -> Vec<String> {
        let mut merged: BTreeMap<String, String> = self
            .seen_sources
            .lock()
            .map(|m| m.clone())
            .unwrap_or_default();
        for key in blocked {
            if let Some(norm) = normalize_notification_source_key(key) {
                merged
                    .entry(norm.clone())
                    .or_insert_with(|| display_name_from_key(&norm));
            }
        }
        merged.into_values().collect()
    }

    fn is_duplicate_and_record(&self, source_key: &str, title: &str, body: &str) -> bool {
        self.deduper
            .lock()
            .map(|mut d| d.is_duplicate_and_record(source_key, title, body, Instant::now()))
            .unwrap_or(false)
    }
}

pub fn set_capture_enabled_flag(enabled: bool) {
    CAPTURE_ENABLED.store(enabled, Ordering::SeqCst);
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn display_name_from_key(key: &str) -> String {
    let clean = key.trim();
    if clean.is_empty() {
        return "Windows".to_string();
    }
    clean
        .split_whitespace()
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<String>>()
        .join(" ")
}

fn clean_source_name(raw: &str, fallback: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return fallback.to_string();
    }
    let lower = trimmed.to_lowercase();
    if lower == "telegram desktop" || lower == "telegram.exe" {
        return "Telegram".to_string();
    }
    if lower == "google chrome" {
        return "Chrome".to_string();
    }
    if lower == "microsoft edge" {
        return "Edge".to_string();
    }
    if lower == "opera internet browser" {
        return "Opera".to_string();
    }
    trimmed.to_string()
}

pub fn is_notification_source_blocked(source: &str, blocked: &[String]) -> bool {
    let Some(key) = normalize_notification_source_key(source) else {
        return false;
    };
    blocked.iter().any(|entry| {
        let Some(b) = normalize_notification_source_key(entry) else {
            return false;
        };
        if key == b {
            return true;
        }
        b.chars().count() >= 3 && (key.contains(&b) || b.contains(&key))
    })
}

fn has_ascii_word(haystack: &str, word: &str) -> bool {
    haystack
        .split(|c: char| !c.is_alphanumeric())
        .any(|tok| tok == word)
}

pub fn detect_media_kind(title: &str, body: &str, has_media_image: bool) -> Option<String> {
    let combined = format!("{title}\n{body}");
    let lower = combined.to_lowercase();

    let is_video = ['📹', '🎥', '🎬', '🎞'].iter().any(|c| combined.contains(*c))
        || lower.contains("видеосообщение")
        || lower.contains("кружочек")
        || lower.contains("video message")
        || lower.contains("видео")
        || lower.contains("відео")
        || has_ascii_word(&lower, "video")
        || has_ascii_word(&lower, "gif");
    if is_video {
        return Some("video".to_string());
    }

    let is_audio = ['🎤', '🎧', '🎵'].iter().any(|c| combined.contains(*c))
        || lower.contains("голосовое")
        || lower.contains("голосове")
        || lower.contains("voice message")
        || lower.contains("audio message")
        || lower.contains("аудиосообщение")
        || lower.contains("аудіоповідомлення");
    if is_audio {
        return Some("audio".to_string());
    }

    let is_photo = ['📷', '🖼', '📸'].iter().any(|c| combined.contains(*c))
        || lower.contains("фотография")
        || lower.contains("фотографія")
        || lower.contains("изображение")
        || lower.contains("зображення")
        || lower.contains("стикер")
        || lower.contains("стікер")
        || has_ascii_word(&lower, "фото")
        || has_ascii_word(&lower, "photo")
        || has_ascii_word(&lower, "sticker");
    if is_photo {
        return Some("photo".to_string());
    }

    let is_file = ['📎', '📄'].iter().any(|c| combined.contains(*c))
        || lower.contains("документ")
        || lower.contains("файл")
        || has_ascii_word(&lower, "document")
        || has_ascii_word(&lower, "attachment");
    if is_file {
        return Some("file".to_string());
    }

    if has_media_image {
        return Some("photo".to_string());
    }
    None
}

/// Encodes a top-down 24-bit BGR pixel buffer (`width * height * 3`) into `data:image/bmp;base64,...`.
pub fn encode_bgr24_bmp_data_url(width: u32, height: u32, bgr24: &[u8]) -> Option<String> {
    if width == 0 || height == 0 || width > 512 || height > 512 {
        return None;
    }
    let expected = (width as usize) * (height as usize) * 3;
    if bgr24.len() < expected {
        return None;
    }
    let row_bytes = (width as usize) * 3;
    let stride = (row_bytes + 3) & !3;
    let pixel_data_size = stride * (height as usize);
    let file_size = 54 + pixel_data_size;

    let mut bmp = Vec::with_capacity(file_size);
    // BITMAPFILEHEADER (14 bytes)
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&(file_size as u32).to_le_bytes());
    bmp.extend_from_slice(&0u16.to_le_bytes());
    bmp.extend_from_slice(&0u16.to_le_bytes());
    bmp.extend_from_slice(&54u32.to_le_bytes());
    // BITMAPINFOHEADER (40 bytes) — negative height = top-down rows.
    bmp.extend_from_slice(&40u32.to_le_bytes());
    bmp.extend_from_slice(&(width as i32).to_le_bytes());
    bmp.extend_from_slice(&(-(height as i32)).to_le_bytes());
    bmp.extend_from_slice(&1u16.to_le_bytes());
    bmp.extend_from_slice(&24u16.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&(pixel_data_size as u32).to_le_bytes());
    bmp.extend_from_slice(&0i32.to_le_bytes());
    bmp.extend_from_slice(&0i32.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());

    let pad = stride - row_bytes;
    for y in 0..(height as usize) {
        let start = y * row_bytes;
        bmp.extend_from_slice(&bgr24[start..start + row_bytes]);
        for _ in 0..pad {
            bmp.push(0);
        }
    }

    let b64 = crate::system_app::encode_base64(&bmp);
    Some(format!("data:image/bmp;base64,{b64}"))
}

fn build_test_media_preview() -> Option<String> {
    let w = 128u32;
    let h = 80u32;
    let mut bgr = Vec::with_capacity((w * h * 3) as usize);
    for y in 0..h {
        for x in 0..w {
            let fx = x as f32 / w as f32;
            let fy = y as f32 / h as f32;
            let r = (24.0 + fx * 66.0 + fy * 32.0).clamp(0.0, 255.0) as u8;
            let g = (38.0 + fx * 80.0 + (1.0 - fy) * 58.0).clamp(0.0, 255.0) as u8;
            let b = (92.0 + fx * 110.0 + (1.0 - fy) * 44.0).clamp(0.0, 255.0) as u8;
            bgr.extend_from_slice(&[b, g, r]);
        }
    }
    encode_bgr24_bmp_data_url(w, h, &bgr)
}

#[cfg(windows)]
mod win_hook {
    use super::{
        clean_source_name, detect_media_kind, encode_bgr24_bmp_data_url,
        is_notification_source_blocked, now_epoch_ms, NotificationHistoryState,
        SystemNotificationPayload, CAPTURE_ENABLED, SYS_NOTIF_SEQ,
    };
    use crate::settings::{normalize_notification_source_key, SettingsState};
    use std::ffi::c_void;
    use std::sync::atomic::Ordering;
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;
    use tauri::{Emitter, Manager};
    use windows::Win32::Foundation::{CloseHandle, HWND, RECT};
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
        SelectObject, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DIB_RGB_COLORS, HALFTONE, SRCCOPY,
    };
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, SetWinEventHook, TreeScope_Descendants,
        UIA_ButtonControlTypeId, UIA_ImageControlTypeId, UIA_TextControlTypeId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, GetClassNameW, GetWindowLongPtrW, GetWindowRect, GetWindowTextW,
        GetWindowThreadProcessId, IsWindow, IsWindowVisible, ShowWindow, TranslateMessage,
        EVENT_OBJECT_SHOW, GWL_EXSTYLE, MSG, OBJID_WINDOW, PW_RENDERFULLCONTENT, SW_HIDE,
        WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
    };

    #[derive(Clone, Copy, Debug)]
    enum CandidateKind {
        NativeToast,
        TelegramPopup,
    }

    static CANDIDATE_TX: OnceLock<Mutex<Sender<(isize, CandidateKind)>>> = OnceLock::new();
    static LISTENER_STARTED: OnceLock<()> = OnceLock::new();

    fn window_class_name(hwnd: HWND) -> String {
        let mut buf = [0u16; 128];
        let len = unsafe { GetClassNameW(hwnd, &mut buf) };
        if len > 0 {
            String::from_utf16_lossy(&buf[..len as usize])
        } else {
            String::new()
        }
    }

    fn window_title_text(hwnd: HWND) -> String {
        let mut buf = [0u16; 128];
        let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
        if len > 0 {
            String::from_utf16_lossy(&buf[..len as usize])
        } else {
            String::new()
        }
    }

    fn process_exe_stem(hwnd: HWND) -> Option<String> {
        let mut pid = 0u32;
        unsafe {
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if pid == 0 {
            return None;
        }
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()? };
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = unsafe {
            QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                windows::core::PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
            .is_ok()
        };
        unsafe {
            let _ = CloseHandle(handle);
        }
        if !ok || len == 0 {
            return None;
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        let stem = std::path::Path::new(&full)
            .file_stem()
            .and_then(|s| s.to_str())?
            .to_ascii_lowercase();
        Some(stem)
    }

    unsafe extern "system" fn win_event_proc(
        _hook: windows::Win32::UI::Accessibility::HWINEVENTHOOK,
        _event: u32,
        hwnd: HWND,
        id_object: i32,
        id_child: i32,
        _id_event_thread: u32,
        _dwms_event_time: u32,
    ) {
        if !CAPTURE_ENABLED.load(Ordering::Relaxed)
            || id_object != OBJID_WINDOW.0
            || id_child != 0
            || hwnd.0.is_null()
        {
            return;
        }
        if !unsafe { IsWindowVisible(hwnd).as_bool() } {
            return;
        }
        let mut rect = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
            return;
        }
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if !(180..=680).contains(&w) || !(36..=520).contains(&h) {
            return;
        }

        let cls = window_class_name(hwnd);
        let candidate = if cls == "Windows.UI.Core.CoreWindow" {
            match process_exe_stem(hwnd).as_deref() {
                Some("shellexperiencehost") | Some("startmenuexperiencehost") => {
                    Some(CandidateKind::NativeToast)
                }
                _ => None,
            }
        } else {
            let ex = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) };
            let req = (WS_EX_TOPMOST.0 | WS_EX_TOOLWINDOW.0) as isize;
            if (ex & req) == req && w <= 500 && h <= 300 {
                match process_exe_stem(hwnd).as_deref() {
                    Some("telegram") => Some(CandidateKind::TelegramPopup),
                    _ => None,
                }
            } else {
                None
            }
        };

        if let Some(kind) = candidate {
            if let Some(tx_lock) = CANDIDATE_TX.get() {
                if let Ok(tx) = tx_lock.lock() {
                    let _ = tx.send((hwnd.0 as isize, kind));
                }
            }
        }
    }

    fn rect_contains(outer: &RECT, inner: &RECT) -> bool {
        inner.left >= outer.left - 2
            && inner.top >= outer.top - 2
            && inner.right <= outer.right + 2
            && inner.bottom <= outer.bottom + 2
    }

    fn is_ignored_button_label(text: &str) -> bool {
        matches!(
            text.trim().to_lowercase().as_str(),
            "dismiss"
                | "close"
                | "reply"
                | "send"
                | "settings"
                | "more options"
                | "закрыть"
                | "закрити"
                | "ответить"
                | "відповісти"
                | "настройки"
                | "налаштування"
                | "отправить"
                | "надіслати"
        )
    }

    struct CapturedWindow {
        win_rect: RECT,
        w: i32,
        h: i32,
        bgra: Vec<u8>,
    }

    fn capture_window_bgra(hwnd: HWND) -> Option<CapturedWindow> {
        let mut rect = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
            return None;
        }
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if !(120..=900).contains(&w) || !(32..=700).contains(&h) {
            return None;
        }

        let screen_dc = unsafe { GetDC(None) };
        if screen_dc.0.is_null() {
            return None;
        }
        let mem_dc = unsafe { CreateCompatibleDC(screen_dc) };
        if mem_dc.0.is_null() {
            unsafe { ReleaseDC(None, screen_dc) };
            return None;
        }

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut c_void = std::ptr::null_mut();
        let hbm = unsafe { CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0).ok() };
        let Some(hbm) = hbm else {
            unsafe {
                let _ = DeleteDC(mem_dc);
                ReleaseDC(None, screen_dc);
            }
            return None;
        };
        if bits.is_null() {
            unsafe {
                let _ = DeleteObject(hbm);
                let _ = DeleteDC(mem_dc);
                ReleaseDC(None, screen_dc);
            }
            return None;
        }

        let old = unsafe { SelectObject(mem_dc, hbm) };
        let byte_len = (w as usize) * (h as usize) * 4;
        let pw_ok = unsafe {
            PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool()
        };
        let mut bgra = vec![0u8; byte_len];
        unsafe {
            std::ptr::copy_nonoverlapping(bits as *const u8, bgra.as_mut_ptr(), byte_len);
        }
        let has_content = pw_ok && bgra.iter().any(|&b| b != 0);
        if !has_content {
            let _ = unsafe { BitBlt(mem_dc, 0, 0, w, h, screen_dc, rect.left, rect.top, SRCCOPY) };
            unsafe {
                std::ptr::copy_nonoverlapping(bits as *const u8, bgra.as_mut_ptr(), byte_len);
            }
        }

        unsafe {
            SelectObject(mem_dc, old);
            let _ = DeleteObject(hbm);
            let _ = DeleteDC(mem_dc);
            ReleaseDC(None, screen_dc);
        }
        if !bgra.iter().any(|&b| b != 0) {
            return None;
        }
        Some(CapturedWindow {
            win_rect: rect,
            w,
            h,
            bgra,
        })
    }

    fn crop_and_scale_to_bmp(
        cap: &CapturedWindow,
        sub: &RECT,
        max_w: u32,
        max_h: u32,
    ) -> Option<String> {
        let sx = (sub.left - cap.win_rect.left).clamp(0, cap.w - 1);
        let sy = (sub.top - cap.win_rect.top).clamp(0, cap.h - 1);
        let ex = (sub.right - cap.win_rect.left).clamp(sx + 1, cap.w);
        let ey = (sub.bottom - cap.win_rect.top).clamp(sy + 1, cap.h);
        let sw = (ex - sx) as u32;
        let sh = (ey - sy) as u32;
        if sw < 12 || sh < 12 {
            return None;
        }

        let scale = (max_w as f32 / sw as f32)
            .min(max_h as f32 / sh as f32)
            .min(1.0);
        let dw = ((sw as f32 * scale).round() as u32).clamp(1, max_w);
        let dh = ((sh as f32 * scale).round() as u32).clamp(1, max_h);

        let screen_dc = unsafe { GetDC(None) };
        if screen_dc.0.is_null() {
            return None;
        }
        let src_dc = unsafe { CreateCompatibleDC(screen_dc) };
        let dst_dc = unsafe { CreateCompatibleDC(screen_dc) };
        if src_dc.0.is_null() || dst_dc.0.is_null() {
            unsafe {
                if !src_dc.0.is_null() {
                    let _ = DeleteDC(src_dc);
                }
                if !dst_dc.0.is_null() {
                    let _ = DeleteDC(dst_dc);
                }
                ReleaseDC(None, screen_dc);
            }
            return None;
        }

        let src_bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: cap.w,
                biHeight: -cap.h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let dst_bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: dw as i32,
                biHeight: -(dh as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut src_bits: *mut c_void = std::ptr::null_mut();
        let mut dst_bits: *mut c_void = std::ptr::null_mut();
        let src_hbm =
            unsafe { CreateDIBSection(src_dc, &src_bmi, DIB_RGB_COLORS, &mut src_bits, None, 0).ok() };
        let dst_hbm =
            unsafe { CreateDIBSection(dst_dc, &dst_bmi, DIB_RGB_COLORS, &mut dst_bits, None, 0).ok() };

        let result = match (src_hbm, dst_hbm) {
            (Some(s_hbm), Some(d_hbm)) if !src_bits.is_null() && !dst_bits.is_null() => {
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        cap.bgra.as_ptr(),
                        src_bits as *mut u8,
                        cap.bgra.len(),
                    );
                    let old_s = SelectObject(src_dc, s_hbm);
                    let old_d = SelectObject(dst_dc, d_hbm);
                    SetStretchBltMode(dst_dc, HALFTONE);
                    let ok = StretchBlt(
                        dst_dc,
                        0,
                        0,
                        dw as i32,
                        dh as i32,
                        src_dc,
                        sx,
                        sy,
                        sw as i32,
                        sh as i32,
                        SRCCOPY,
                    )
                    .as_bool();
                    let bmp_url = if ok {
                        let px_count = (dw as usize) * (dh as usize);
                        let bgra_slice =
                            std::slice::from_raw_parts(dst_bits as *const u8, px_count * 4);
                        let mut bgr24 = Vec::with_capacity(px_count * 3);
                        for px in bgra_slice.chunks_exact(4) {
                            bgr24.extend_from_slice(&[px[0], px[1], px[2]]);
                        }
                        encode_bgr24_bmp_data_url(dw, dh, &bgr24)
                    } else {
                        None
                    };
                    SelectObject(src_dc, old_s);
                    SelectObject(dst_dc, old_d);
                    let _ = DeleteObject(s_hbm);
                    let _ = DeleteObject(d_hbm);
                    bmp_url
                }
            }
            (s_opt, d_opt) => unsafe {
                if let Some(s) = s_opt {
                    let _ = DeleteObject(s);
                }
                if let Some(d) = d_opt {
                    let _ = DeleteObject(d);
                }
                None
            },
        };

        unsafe {
            let _ = DeleteDC(src_dc);
            let _ = DeleteDC(dst_dc);
            ReleaseDC(None, screen_dc);
        }
        result
    }

    fn process_candidate(app: &tauri::AppHandle, uia: &IUIAutomation, hwnd_raw: isize, kind: CandidateKind) {
        let hwnd = HWND(hwnd_raw as *mut c_void);
        if !unsafe { IsWindow(hwnd).as_bool() } || !unsafe { IsWindowVisible(hwnd).as_bool() } {
            return;
        }
        let Ok(root) = (unsafe { uia.ElementFromHandle(hwnd) }) else {
            return;
        };
        let Ok(true_cond) = (unsafe { uia.CreateTrueCondition() }) else {
            return;
        };
        let Ok(elements) = (unsafe { root.FindAll(TreeScope_Descendants, &true_cond) }) else {
            return;
        };
        let count = unsafe { elements.Length().unwrap_or(0) };
        if count <= 0 {
            return;
        }

        let mut win_rect = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut win_rect) }.is_err() {
            return;
        }
        let win_w = win_rect.right - win_rect.left;
        let win_h = win_rect.bottom - win_rect.top;
        let win_title_lower = window_title_text(hwnd).to_lowercase();

        let mut looks_like_toast = matches!(kind, CandidateKind::TelegramPopup)
            || win_title_lower.contains("notification")
            || win_title_lower.contains("уведомлен")
            || win_title_lower.contains("сповіщен")
            || win_title_lower.contains("notific");

        let mut button_rects: Vec<RECT> = Vec::new();
        let mut text_items: Vec<(String, String, RECT)> = Vec::new();
        let mut image_rects: Vec<RECT> = Vec::new();

        for i in 0..count {
            let Ok(el) = (unsafe { elements.GetElement(i) }) else {
                continue;
            };
            let Ok(ct) = (unsafe { el.CurrentControlType() }) else {
                continue;
            };
            let auto_id = unsafe { el.CurrentAutomationId().ok() }
                .map(|b| b.to_string())
                .unwrap_or_default();
            if !looks_like_toast {
                let id_l = auto_id.to_lowercase();
                if id_l.contains("toast")
                    || id_l.contains("appnametext")
                    || id_l.contains("titletext")
                    || id_l.contains("messagetext")
                    || id_l.contains("attributiontext")
                    || id_l.contains("headertext")
                {
                    looks_like_toast = true;
                }
            }
            let rect = unsafe { el.CurrentBoundingRectangle() }.unwrap_or_default();
            if ct == UIA_ButtonControlTypeId {
                if rect.right > rect.left && rect.bottom > rect.top {
                    button_rects.push(rect);
                }
            } else if ct == UIA_TextControlTypeId {
                let name = unsafe { el.CurrentName().ok() }
                    .map(|b| b.to_string())
                    .unwrap_or_default();
                let clean = name.trim();
                if !clean.is_empty() && !is_ignored_button_label(clean) {
                    text_items.push((auto_id, clean.to_string(), rect));
                }
            } else if ct == UIA_ImageControlTypeId {
                let iw = rect.right - rect.left;
                let ih = rect.bottom - rect.top;
                let full_bg = iw >= win_w - 8 && ih >= win_h - 8;
                if iw >= 12 && ih >= 12 && !full_bg {
                    image_rects.push(rect);
                }
            }
        }

        if !looks_like_toast {
            return;
        }

        let filtered_texts: Vec<(String, String, RECT)> = text_items
            .into_iter()
            .filter(|(_, _, r)| !button_rects.iter().any(|br| rect_contains(br, r)))
            .collect();

        let mut source_raw = String::new();
        let mut title = String::new();
        let mut body_parts: Vec<String> = Vec::new();
        let mut used_ids = false;

        for (auto_id, txt, _) in &filtered_texts {
            match auto_id.as_str() {
                "AppNameText" | "HeaderText" => {
                    if source_raw.is_empty() {
                        source_raw = txt.clone();
                        used_ids = true;
                    }
                }
                "TitleText" => {
                    if title.is_empty() {
                        title = txt.clone();
                        used_ids = true;
                    }
                }
                id if id.starts_with("MessageText") => {
                    body_parts.push(txt.clone());
                    used_ids = true;
                }
                _ => {}
            }
        }

        if !used_ids {
            let mut ordered = filtered_texts;
            ordered.sort_by_key(|(_, _, r)| (r.top, r.left));
            if matches!(kind, CandidateKind::TelegramPopup) {
                source_raw = "Telegram".to_string();
                if let Some((_, first, _)) = ordered.first() {
                    title = first.clone();
                }
                for (_, txt, _) in ordered.iter().skip(1) {
                    body_parts.push(txt.clone());
                }
            } else if ordered.len() >= 3 {
                source_raw = ordered[0].1.clone();
                title = ordered[1].1.clone();
                for (_, txt, _) in ordered.iter().skip(2) {
                    body_parts.push(txt.clone());
                }
            } else if ordered.len() == 2 {
                title = ordered[0].1.clone();
                body_parts.push(ordered[1].1.clone());
            } else if ordered.len() == 1 {
                title = ordered[0].1.clone();
            }
        }

        let body = body_parts.join("\n").trim().to_string();
        let title = title.trim().to_string();
        if title.is_empty() && body.is_empty() {
            return;
        }

        let fallback_source = match kind {
            CandidateKind::TelegramPopup => "Telegram",
            CandidateKind::NativeToast => "Windows",
        };
        let source = clean_source_name(&source_raw, fallback_source);
        let source_key = normalize_notification_source_key(&source)
            .unwrap_or_else(|| "windows".to_string());

        let mut icon_data_url = None;
        let mut media_data_url = None;
        if !image_rects.is_empty() {
            if let Some(cap) = capture_window_bgra(hwnd) {
                for img_r in &image_rects {
                    let iw = (img_r.right - img_r.left).max(1) as f32;
                    let ih = (img_r.bottom - img_r.top).max(1) as f32;
                    let ratio = iw / ih;
                    let is_left = img_r.left - win_rect.left < win_w / 2;
                    if icon_data_url.is_none()
                        && is_left
                        && iw <= 84.0
                        && ih <= 84.0
                        && (0.68..=1.48).contains(&ratio)
                    {
                        icon_data_url = crop_and_scale_to_bmp(&cap, img_r, 36, 36);
                    } else if media_data_url.is_none() && (iw > 84.0 || ih > 84.0) {
                        media_data_url = crop_and_scale_to_bmp(&cap, img_r, 160, 96);
                    }
                }
            }
        }

        let media_kind = detect_media_kind(&title, &body, media_data_url.is_some());

        if let Some(history) = app.try_state::<NotificationHistoryState>() {
            if history.record_seen_source(&source_key, &source) {
                let _ = app.emit("slate://notification-sources-changed", &source_key);
            }
        }

        let (enabled, suppress_native, blocked_list) = app
            .try_state::<SettingsState>()
            .map(|s| s.notification_capture_config())
            .unwrap_or_else(|| (true, true, Vec::new()));
        if !enabled {
            return;
        }

        if suppress_native {
            unsafe {
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
        }

        if is_notification_source_blocked(&source_key, &blocked_list) {
            return;
        }

        if let Some(history) = app.try_state::<NotificationHistoryState>() {
            if history.is_duplicate_and_record(&source_key, &title, &body) {
                return;
            }
        }

        let payload = SystemNotificationPayload {
            id: format!("sys-{}", SYS_NOTIF_SEQ.fetch_add(1, Ordering::Relaxed)),
            source,
            source_key,
            title,
            body,
            icon_data_url,
            media_data_url,
            media_kind,
            timestamp_ms: now_epoch_ms(),
        };
        crate::island::push_system_notification(app, payload);
    }

    pub fn start(app: &tauri::AppHandle) {
        if LISTENER_STARTED.set(()).is_err() {
            return;
        }
        let (tx, rx) = mpsc::channel::<(isize, CandidateKind)>();
        let _ = CANDIDATE_TX.set(Mutex::new(tx));

        let app_handle = app.clone();
        std::thread::Builder::new()
            .name("slate-notif-worker".to_string())
            .spawn(move || {
                let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
                let uia: Result<IUIAutomation, _> =
                    unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) };
                let Ok(uia) = uia else {
                    return;
                };
                while let Ok((hwnd_raw, kind)) = rx.recv() {
                    if !CAPTURE_ENABLED.load(Ordering::Relaxed) {
                        continue;
                    }
                    std::thread::sleep(Duration::from_millis(65));
                    process_candidate(&app_handle, &uia, hwnd_raw, kind);
                }
            })
            .ok();

        std::thread::Builder::new()
            .name("slate-notif-hook".to_string())
            .spawn(|| {
                let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
                let hook = unsafe {
                    SetWinEventHook(
                        EVENT_OBJECT_SHOW,
                        EVENT_OBJECT_SHOW,
                        None,
                        Some(win_event_proc),
                        0,
                        0,
                        WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                    )
                };
                if hook.0.is_null() {
                    return;
                }
                let mut msg = MSG::default();
                while unsafe {
                    windows::Win32::UI::WindowsAndMessaging::GetMessageW(&mut msg, None, 0, 0)
                }
                .as_bool()
                {
                    unsafe {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
            })
            .ok();
    }
}

pub fn start_notification_listener(app: &tauri::AppHandle, initial_settings: &AppSettings) {
    set_capture_enabled_flag(initial_settings.island_notifications_enabled);
    if let Some(history) = app.try_state::<NotificationHistoryState>() {
        history.seed_from_blocked(&initial_settings.blocked_notification_sources);
    }
    #[cfg(windows)]
    win_hook::start(app);
}

#[tauri::command]
pub fn get_seen_notification_sources(
    history: tauri::State<'_, NotificationHistoryState>,
    settings: tauri::State<'_, SettingsState>,
) -> Vec<String> {
    let (_, _, blocked) = settings.notification_capture_config();
    history.list_sources(&blocked)
}

#[tauri::command]
pub fn block_notification_source(
    app: tauri::AppHandle,
    settings: tauri::State<'_, SettingsState>,
    history: tauri::State<'_, NotificationHistoryState>,
    source: String,
) -> Result<Vec<String>, String> {
    let key = normalize_notification_source_key(&source)
        .ok_or_else(|| "empty_source".to_string())?;
    history.record_seen_source(&key, source.trim());

    let mut updated = settings
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    updated.blocked_notification_sources.push(key);
    updated.blocked_notification_sources =
        normalize_blocked_sources_list(updated.blocked_notification_sources);
    save_settings_atomic(&app, &updated)?;
    if let Ok(mut guard) = settings.0.lock() {
        guard.blocked_notification_sources = updated.blocked_notification_sources.clone();
    }
    let _ = app.emit(
        "slate://notification-sources-changed",
        &updated.blocked_notification_sources,
    );
    Ok(updated.blocked_notification_sources)
}

#[tauri::command]
pub fn unblock_notification_source(
    app: tauri::AppHandle,
    settings: tauri::State<'_, SettingsState>,
    source: String,
) -> Result<Vec<String>, String> {
    let Some(key) = normalize_notification_source_key(&source) else {
        return Ok(settings
            .0
            .lock()
            .map(|s| s.blocked_notification_sources.clone())
            .unwrap_or_default());
    };
    let mut updated = settings
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    let prev_len = updated.blocked_notification_sources.len();
    updated.blocked_notification_sources.retain(|existing| {
        normalize_notification_source_key(existing).as_deref() != Some(key.as_str())
    });
    if updated.blocked_notification_sources.len() != prev_len {
        save_settings_atomic(&app, &updated)?;
        if let Ok(mut guard) = settings.0.lock() {
            guard.blocked_notification_sources = updated.blocked_notification_sources.clone();
        }
        let _ = app.emit(
            "slate://notification-sources-changed",
            &updated.blocked_notification_sources,
        );
    }
    Ok(updated.blocked_notification_sources)
}

#[tauri::command]
pub fn push_test_island_notification(
    app: tauri::AppHandle,
    long_mode: Option<bool>,
) -> Result<(), String> {
    let lang = crate::settings::app_effective_language(&app);
    let is_long = long_mode.unwrap_or(false);

    let (source, title, body, media_data_url, media_kind) = if is_long {
        let (title, body) = match lang.as_str() {
            "en" => (
                "Alex · Design Team",
                "Sent the new video preview for the release.\nLine 2: check contrast on the top bar.\nLine 3: scrollbar stays dark and thin.\nLine 4: capsule grows only slightly past 3 lines.\nLine 5: hover pauses the auto-hide timer.\nLine 6: scroll down with the mouse wheel.\nLine 7: press the bell button to mute this app.",
            ),
            "uk" => (
                "Олексій · Команда дизайну",
                "Надіслав нове відео-прев’ю до релізу.\nРядок 2: перевір контраст верхньої панелі.\nРядок 3: скролбар залишається тонким і темним.\nРядок 4: капсула лише трохи збільшується.\nРядок 5: наведення ставить таймер на паузу.\nРядок 6: гортайте вниз коліщатком миші.\nРядок 7: натисніть дзвіночок, щоб вимкнути це джерело.",
            ),
            _ => (
                "Алексей · Команда дизайна",
                "Отправил новое видео-превью к релизу.\nСтрока 2: проверь контраст верхней панели.\nСтрока 3: скроллбар остаётся тонким и тёмным.\nСтрока 4: капсула увеличивается лишь слегка.\nСтрока 5: наведение ставит таймер на паузу.\nСтрока 6: прокрутите текст колёсиком мыши.\nСтрока 7: нажмите колокольчик, чтобы заблокировать источник.",
            ),
        };
        (
            "Telegram",
            title,
            body,
            build_test_media_preview(),
            Some("video".to_string()),
        )
    } else {
        let (title, body) = match lang.as_str() {
            "en" => (
                "Slate Dynamic Island",
                "Short system notification preview.\nFits cleanly in compact mode (1–3 lines).",
            ),
            "uk" => (
                "Slate Dynamic Island",
                "Коротке системне сповіщення.\nАкуратно вміщується в компактному режимі.",
            ),
            _ => (
                "Slate Dynamic Island",
                "Короткое системное уведомление.\nАккуратно помещается в компактном режиме.",
            ),
        };
        ("Windows", title, body, None, None)
    };

    let payload = SystemNotificationPayload {
        id: format!("test-{}", SYS_NOTIF_SEQ.fetch_add(1, Ordering::Relaxed)),
        source: source.to_string(),
        source_key: normalize_notification_source_key(source)
            .unwrap_or_else(|| "windows".to_string()),
        title: title.to_string(),
        body: body.to_string(),
        icon_data_url: None,
        media_data_url,
        media_kind,
        timestamp_ms: now_epoch_ms(),
    };
    crate::island::push_system_notification(&app, payload);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        detect_media_kind, encode_bgr24_bmp_data_url, is_notification_source_blocked,
        NotificationDeduper,
    };
    use std::time::{Duration, Instant};

    #[test]
    fn matches_and_normalizes_blocked_notification_sources() {
        let blocked = vec![
            "windows security".to_string(),
            "opera.exe".to_string(),
            "discord".to_string(),
        ];
        assert!(is_notification_source_blocked("Windows Security", &blocked));
        assert!(is_notification_source_blocked("Opera", &blocked));
        assert!(is_notification_source_blocked("Opera GX", &blocked));
        assert!(is_notification_source_blocked("  DISCORD.EXE  ", &blocked));
        assert!(!is_notification_source_blocked("Telegram", &blocked));
        assert!(!is_notification_source_blocked("   ", &blocked));
    }

    #[test]
    fn detects_media_kind_from_markers_and_preview() {
        assert_eq!(
            detect_media_kind("Chat", "📹 Видеосообщение", false).as_deref(),
            Some("video")
        );
        assert_eq!(
            detect_media_kind("Alex", "Sent a GIF", false).as_deref(),
            Some("video")
        );
        assert_eq!(
            detect_media_kind("Alex", "🎤 Голосовое сообщение", false).as_deref(),
            Some("audio")
        );
        assert_eq!(
            detect_media_kind("Channel", "🖼 Фотография", false).as_deref(),
            Some("photo")
        );
        assert_eq!(
            detect_media_kind("Channel", "📎 Отчёт.pdf", false).as_deref(),
            Some("file")
        );
        assert_eq!(
            detect_media_kind("Channel", "Check this out", true).as_deref(),
            Some("photo")
        );
        assert_eq!(detect_media_kind("Channel", "Plain message", false), None);
    }

    #[test]
    fn deduplicates_identical_notifications_within_window() {
        let mut dedup = NotificationDeduper::default();
        let t0 = Instant::now();
        assert!(!dedup.is_duplicate_and_record("telegram", "Alex", "Hello", t0));
        assert!(dedup.is_duplicate_and_record(
            "Telegram",
            "Alex",
            "Hello",
            t0 + Duration::from_millis(800)
        ));
        assert!(!dedup.is_duplicate_and_record(
            "telegram",
            "Alex",
            "Hello",
            t0 + Duration::from_millis(2600)
        ));
    }

    #[test]
    fn encodes_valid_24bit_bmp_data_url() {
        let pixels = [255u8, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255];
        let url = encode_bgr24_bmp_data_url(2, 2, &pixels).expect("valid bmp");
        let b64 = url
            .strip_prefix("data:image/bmp;base64,")
            .expect("bmp data url prefix");
        // 2x2 24-bit BMP: 54-byte header + 2 rows padded to 8 bytes each = 70 bytes -> 96 base64 chars.
        assert_eq!(b64.len(), 96);
        assert!(b64.starts_with("Qk1"));
        assert!(encode_bgr24_bmp_data_url(0, 2, &pixels).is_none());
    }
}
