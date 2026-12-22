//! Event-driven Clipboard History Manager for Slate v2.0.0.
//! Uses a message-only Win32 window (HWND_MESSAGE + AddClipboardFormatListener + GetMessageW)
//! so idle CPU usage is strictly 0%. Supports text (`CF_UNICODETEXT`) and images (`CF_DIB`),
//! password-manager exclusions, GDI thumbnail generation, and instant auto-paste.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

const CLIPBOARD_FILE_NAME: &str = "clipboard_history.json";
const CLIPBOARD_MEDIA_DIR_NAME: &str = "clipboard-media";
pub const MAX_UNPINNED_ITEMS: usize = 50;
pub const MAX_PINNED_ITEMS: usize = 30;
pub const MAX_ITEM_CHARS: usize = 100_000;
pub const MAX_UNPINNED_IMAGES: usize = 15;
pub const MAX_UNPINNED_IMAGE_BYTES: u64 = 80 * 1024 * 1024;
pub const MIN_DIB_BYTES: usize = 40;
pub const MAX_DIB_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_IMAGE_DIM: u32 = 16_384;
const THUMB_MAX_WIDTH: u32 = 280;
const THUMB_MAX_HEIGHT: u32 = 280;
const BI_RGB: u32 = 0;
const BI_BITFIELDS: u32 = 3;
const BI_ALPHABITFIELDS: u32 = 6;

fn default_kind_text() -> String {
    "text".to_string()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardItem {
    pub id: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub created_at_ms: u64,
    #[serde(default)]
    pub char_count: usize,
    #[serde(default = "default_kind_text")]
    pub kind: String,
    #[serde(default)]
    pub image_id: Option<String>,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    #[serde(default)]
    pub size_bytes: Option<u64>,
    #[serde(default)]
    pub content_hash: Option<String>,
}

impl ClipboardItem {
    pub fn is_image(&self) -> bool {
        self.kind == "image"
    }

    pub fn is_text(&self) -> bool {
        !self.is_image()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DibHeaderInfo {
    pub bi_size: usize,
    pub width: u32,
    pub height: u32,
    pub bit_count: u16,
    pub compression: u32,
    pub pixel_offset: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardSnapshot {
    #[serde(default)]
    pub items: Vec<ClipboardItem>,
    #[serde(default)]
    pub paused: bool,
}

#[derive(Default)]
struct ClipboardStore {
    items: Vec<ClipboardItem>,
    paused: bool,
    next_seq: u64,
    app_data_dir: Option<PathBuf>,
}

impl ClipboardStore {
    fn snapshot(&self) -> ClipboardSnapshot {
        ClipboardSnapshot {
            items: self.items.clone(),
            paused: self.paused,
        }
    }
}

#[derive(Clone, Default)]
pub struct ClipboardState(Arc<Mutex<ClipboardStore>>);

impl ClipboardState {
    pub fn snapshot_text_items(&self) -> Vec<ClipboardItem> {
        self.0
            .lock()
            .map(|s| {
                s.items
                    .iter()
                    .filter(|item| item.is_text())
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn replace_items(&self, app: &tauri::AppHandle, raw_items: Vec<ClipboardItem>) {
        let mut cleaned = Vec::new();
        for (idx, mut item) in raw_items.into_iter().enumerate() {
            if item.is_image() {
                continue;
            }
            if item.text.trim().is_empty() {
                continue;
            }
            let char_count = item.text.chars().count();
            if char_count == 0 || char_count > MAX_ITEM_CHARS {
                continue;
            }
            item.kind = default_kind_text();
            item.image_id = None;
            item.width = None;
            item.height = None;
            item.size_bytes = None;
            item.content_hash = None;
            item.char_count = char_count;
            if item.id.trim().is_empty() {
                item.id = format!("clip-{}-{idx}", item.created_at_ms);
            }
            cleaned.push(item);
        }
        let _ = sort_and_trim_items(&mut cleaned);

        let dir_opt = if let Ok(mut store) = self.0.lock() {
            let old_images: Vec<String> = store
                .items
                .iter()
                .filter_map(|i| i.image_id.clone())
                .collect();
            store.items = cleaned;
            persist_store(&store);
            store.app_data_dir.clone().map(|d| (d, old_images))
        } else {
            None
        };

        if let Some((dir, old_images)) = dir_opt {
            for img_id in old_images {
                remove_clipboard_image_files(&dir, &img_id);
            }
        }

        emit_clipboard_updated_if_visible(app);
    }
}

fn emit_clipboard_updated_if_visible(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("quick_capture") {
        if win.is_visible().unwrap_or(false) {
            let _ = app.emit_to("quick_capture", "slate://clipboard-updated", ());
        }
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn fnv1a_64_hex(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

pub fn is_valid_clip_image_id(id: &str) -> bool {
    if id.len() < 5 || id.len() > 80 {
        return false;
    }
    id.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn read_u16_le(buf: &[u8], off: usize) -> Option<u16> {
    let bytes: [u8; 2] = buf.get(off..off + 2)?.try_into().ok()?;
    Some(u16::from_le_bytes(bytes))
}

fn read_u32_le(buf: &[u8], off: usize) -> Option<u32> {
    let bytes: [u8; 4] = buf.get(off..off + 4)?.try_into().ok()?;
    Some(u32::from_le_bytes(bytes))
}

fn read_i32_le(buf: &[u8], off: usize) -> Option<i32> {
    let bytes: [u8; 4] = buf.get(off..off + 4)?.try_into().ok()?;
    Some(i32::from_le_bytes(bytes))
}

pub fn parse_dib_header(dib: &[u8]) -> Result<DibHeaderInfo, String> {
    if dib.len() < MIN_DIB_BYTES {
        return Err("dib_too_small".to_string());
    }
    if dib.len() > MAX_DIB_BYTES {
        return Err("dib_too_large".to_string());
    }

    let bi_size = read_u32_le(dib, 0).ok_or_else(|| "invalid_dib".to_string())? as usize;
    if bi_size < MIN_DIB_BYTES || bi_size > dib.len() {
        return Err("invalid_dib_header_size".to_string());
    }
    let width = read_i32_le(dib, 4)
        .ok_or_else(|| "invalid_dib".to_string())?
        .unsigned_abs();
    let height = read_i32_le(dib, 8)
        .ok_or_else(|| "invalid_dib".to_string())?
        .unsigned_abs();
    if width == 0 || height == 0 || width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM {
        return Err("invalid_dib_dimensions".to_string());
    }

    let planes = read_u16_le(dib, 12).ok_or_else(|| "invalid_dib".to_string())?;
    let bit_count = read_u16_le(dib, 14).ok_or_else(|| "invalid_dib".to_string())?;
    let compression = read_u32_le(dib, 16).ok_or_else(|| "invalid_dib".to_string())?;
    let clr_used = read_u32_le(dib, 32).ok_or_else(|| "invalid_dib".to_string())?;

    if planes != 1 || !matches!(bit_count, 1 | 4 | 8 | 16 | 24 | 32) {
        return Err("unsupported_dib_format".to_string());
    }

    let mask_bytes: usize = if bi_size == MIN_DIB_BYTES {
        if compression == BI_BITFIELDS {
            12
        } else if compression == BI_ALPHABITFIELDS {
            16
        } else {
            0
        }
    } else {
        0
    };

    let palette_entries: usize = if clr_used > 0 {
        if bit_count <= 8 {
            (clr_used as usize).min(1usize << bit_count)
        } else {
            (clr_used as usize).min(256)
        }
    } else if bit_count <= 8 {
        1usize << bit_count
    } else {
        0
    };

    let pixel_offset = bi_size
        .checked_add(mask_bytes)
        .and_then(|v| v.checked_add(palette_entries.saturating_mul(4)))
        .ok_or_else(|| "invalid_dib_offset".to_string())?;

    if pixel_offset > dib.len() {
        return Err("dib_truncated".to_string());
    }

    Ok(DibHeaderInfo {
        bi_size,
        width,
        height,
        bit_count,
        compression,
        pixel_offset,
    })
}

pub fn wrap_dib_as_bmp(dib: &[u8]) -> Result<Vec<u8>, String> {
    let info = parse_dib_header(dib)?;
    let bf_off_bits = 14u32
        .checked_add(info.pixel_offset as u32)
        .ok_or_else(|| "bmp_overflow".to_string())?;
    let bf_size = 14u32
        .checked_add(dib.len() as u32)
        .ok_or_else(|| "bmp_overflow".to_string())?;

    let mut out = Vec::with_capacity(14 + dib.len());
    out.extend_from_slice(b"BM");
    out.extend_from_slice(&bf_size.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&bf_off_bits.to_le_bytes());
    out.extend_from_slice(dib);
    Ok(out)
}

fn clipboard_media_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(CLIPBOARD_MEDIA_DIR_NAME)
}

fn dib_file_path(app_data_dir: &Path, image_id: &str) -> PathBuf {
    clipboard_media_dir(app_data_dir).join(format!("{image_id}.dib"))
}

fn thumb_file_path(app_data_dir: &Path, image_id: &str) -> PathBuf {
    clipboard_media_dir(app_data_dir).join(format!("{image_id}_thumb.bmp"))
}

fn write_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create media dir: {e}"))?;
    }
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("clip.bin");
    let mut tmp = target.to_path_buf();
    tmp.set_file_name(format!("{name}.tmp"));

    let mut file = File::create(&tmp).map_err(|e| format!("Failed to create temp file: {e}"))?;
    file.write_all(bytes)
        .map_err(|e| format!("Failed to write temp file: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("Failed to sync temp file: {e}"))?;
    drop(file);

    if target.exists() {
        let _ = fs::remove_file(target);
    }
    fs::rename(&tmp, target).map_err(|e| format!("Failed to finalize file: {e}"))?;
    Ok(())
}

fn remove_clipboard_image_files(app_data_dir: &Path, image_id: &str) {
    if !is_valid_clip_image_id(image_id) {
        return;
    }
    let _ = fs::remove_file(dib_file_path(app_data_dir, image_id));
    let _ = fs::remove_file(thumb_file_path(app_data_dir, image_id));
}

fn cleanup_orphaned_clipboard_media(app_data_dir: &Path, items: &[ClipboardItem]) {
    let dir = clipboard_media_dir(app_data_dir);
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let live_ids: HashSet<&str> = items
        .iter()
        .filter(|i| i.is_image())
        .filter_map(|i| i.image_id.as_deref())
        .collect();

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let keep = if let Some(id) = name.strip_suffix("_thumb.bmp") {
            live_ids.contains(id)
        } else if let Some(id) = name.strip_suffix(".dib") {
            live_ids.contains(id)
        } else {
            false
        };
        if !keep {
            let _ = fs::remove_file(&path);
        }
    }
}

fn sort_and_trim_items(items: &mut Vec<ClipboardItem>) -> Vec<String> {
    items.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.created_at_ms.cmp(&a.created_at_ms))
    });

    let mut pinned_count = 0usize;
    let mut unpinned_count = 0usize;
    let mut unpinned_images = 0usize;
    let mut unpinned_image_bytes = 0u64;
    let mut evicted_image_ids = Vec::new();

    items.retain(|item| {
        let keep = if item.pinned {
            if pinned_count < MAX_PINNED_ITEMS {
                pinned_count += 1;
                true
            } else {
                false
            }
        } else if unpinned_count >= MAX_UNPINNED_ITEMS {
            false
        } else if item.is_image() {
            let bytes = item.size_bytes.unwrap_or(0);
            if unpinned_images < MAX_UNPINNED_IMAGES
                && (unpinned_images == 0 || unpinned_image_bytes.saturating_add(bytes) <= MAX_UNPINNED_IMAGE_BYTES)
            {
                unpinned_images += 1;
                unpinned_image_bytes = unpinned_image_bytes.saturating_add(bytes);
                unpinned_count += 1;
                true
            } else {
                false
            }
        } else {
            unpinned_count += 1;
            true
        };

        if !keep {
            if let Some(ref img_id) = item.image_id {
                evicted_image_ids.push(img_id.clone());
            }
        }
        keep
    });

    evicted_image_ids
}

pub fn upsert_clipboard_item(
    items: &mut Vec<ClipboardItem>,
    raw_text: &str,
    now_ms: u64,
    seq: u64,
) -> bool {
    if raw_text.trim().is_empty() {
        return false;
    }
    let char_count = raw_text.chars().count();
    if char_count == 0 || char_count > MAX_ITEM_CHARS {
        return false;
    }

    if let Some(existing) = items
        .iter_mut()
        .find(|item| item.is_text() && item.text == raw_text)
    {
        existing.created_at_ms = now_ms;
        existing.char_count = char_count;
    } else {
        items.push(ClipboardItem {
            id: format!("clip-{now_ms}-{seq}"),
            text: raw_text.to_string(),
            pinned: false,
            created_at_ms: now_ms,
            char_count,
            kind: default_kind_text(),
            image_id: None,
            width: None,
            height: None,
            size_bytes: None,
            content_hash: None,
        });
    }

    let _ = sort_and_trim_items(items);
    true
}

pub fn upsert_clipboard_image_item(
    items: &mut Vec<ClipboardItem>,
    image_id: String,
    width: u32,
    height: u32,
    size_bytes: u64,
    content_hash: String,
    now_ms: u64,
    seq: u64,
) -> (bool, Vec<String>) {
    if let Some(existing) = items
        .iter_mut()
        .find(|item| item.is_image() && item.content_hash.as_deref() == Some(content_hash.as_str()))
    {
        existing.created_at_ms = now_ms;
        let evicted = sort_and_trim_items(items);
        return (false, evicted);
    }

    items.push(ClipboardItem {
        id: format!("clip-{now_ms}-{seq}"),
        text: String::new(),
        pinned: false,
        created_at_ms: now_ms,
        char_count: 0,
        kind: "image".to_string(),
        image_id: Some(image_id),
        width: Some(width),
        height: Some(height),
        size_bytes: Some(size_bytes),
        content_hash: Some(content_hash),
    });

    let evicted = sort_and_trim_items(items);
    (true, evicted)
}

pub fn toggle_pin_item(items: &mut Vec<ClipboardItem>, id: &str) -> bool {
    let Some(idx) = items.iter().position(|item| item.id == id) else {
        return false;
    };
    let will_pin = !items[idx].pinned;
    items[idx].pinned = will_pin;

    if will_pin {
        let pinned_indices: Vec<(usize, u64)> = items
            .iter()
            .enumerate()
            .filter(|(_, item)| item.pinned)
            .map(|(i, item)| (i, item.created_at_ms))
            .collect();
        if pinned_indices.len() > MAX_PINNED_ITEMS {
            if let Some(&(oldest_idx, _)) = pinned_indices.iter().min_by_key(|(_, ts)| *ts) {
                items[oldest_idx].pinned = false;
            }
        }
    }

    let _ = sort_and_trim_items(items);
    true
}

pub fn delete_item(items: &mut Vec<ClipboardItem>, id: &str) -> Option<Option<String>> {
    let pos = items.iter().position(|item| item.id == id)?;
    let removed = items.remove(pos);
    Some(removed.image_id)
}

pub fn clear_unpinned_items(items: &mut Vec<ClipboardItem>) -> (bool, Vec<String>) {
    let before = items.len();
    let mut removed_images = Vec::new();
    items.retain(|item| {
        if item.pinned {
            true
        } else {
            if let Some(ref img_id) = item.image_id {
                removed_images.push(img_id.clone());
            }
            false
        }
    });
    (items.len() != before, removed_images)
}

fn history_file_path(dir: &Path) -> PathBuf {
    dir.join(CLIPBOARD_FILE_NAME)
}

fn load_snapshot_from_dir(dir: &Path) -> ClipboardSnapshot {
    let path = history_file_path(dir);
    let Ok(raw) = fs::read_to_string(path) else {
        return ClipboardSnapshot::default();
    };
    let Ok(mut snap) = serde_json::from_str::<ClipboardSnapshot>(&raw) else {
        return ClipboardSnapshot::default();
    };
    for item in &mut snap.items {
        if item.is_text() {
            item.char_count = item.text.chars().count();
        }
    }
    snap.items.retain(|item| {
        if item.is_image() {
            item.image_id
                .as_deref()
                .is_some_and(|id| is_valid_clip_image_id(id) && dib_file_path(dir, id).is_file())
        } else {
            !item.text.trim().is_empty() && item.char_count <= MAX_ITEM_CHARS
        }
    });
    let evicted = sort_and_trim_items(&mut snap.items);
    for img_id in evicted {
        remove_clipboard_image_files(dir, &img_id);
    }
    cleanup_orphaned_clipboard_media(dir, &snap.items);
    snap
}

fn save_snapshot_atomic(dir: &Path, snap: &ClipboardSnapshot) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create app data dir: {e}"))?;
    let target = history_file_path(dir);
    let tmp = dir.join(format!("{CLIPBOARD_FILE_NAME}.tmp"));
    let json = serde_json::to_vec_pretty(snap)
        .map_err(|e| format!("Failed to serialize clipboard history: {e}"))?;

    let mut file =
        File::create(&tmp).map_err(|e| format!("Failed to create temp clipboard file: {e}"))?;
    file.write_all(&json)
        .map_err(|e| format!("Failed to write temp clipboard file: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("Failed to sync temp clipboard file: {e}"))?;
    drop(file);

    if target.exists() {
        let _ = fs::remove_file(&target);
    }
    fs::rename(&tmp, &target).map_err(|e| format!("Failed to save clipboard history: {e}"))?;
    Ok(())
}

fn persist_store(store: &ClipboardStore) {
    if let Some(ref dir) = store.app_data_dir {
        if let Err(err) = save_snapshot_atomic(dir, &store.snapshot()) {
            eprintln!("Slate clipboard save error: {err}");
        }
    }
}

#[cfg(windows)]
mod win_listener {
    use super::{
        dib_file_path, emit_clipboard_updated_if_visible, fnv1a_64_hex, now_epoch_ms,
        parse_dib_header, persist_store, remove_clipboard_image_files, sort_and_trim_items,
        thumb_file_path, upsert_clipboard_image_item, upsert_clipboard_item, write_bytes_atomic,
        ClipboardState, DibHeaderInfo, BI_RGB, MAX_DIB_BYTES, MAX_ITEM_CHARS, MIN_DIB_BYTES,
        THUMB_MAX_HEIGHT, THUMB_MAX_WIDTH,
    };
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;
    use tauri::Manager;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        GlobalFree, HANDLE, HGLOBAL, HWND, LPARAM, LRESULT, WPARAM,
    };
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, SelectObject,
        SetBrushOrgEx, SetStretchBltMode, StretchDIBits, BITMAPINFO, BITMAPINFOHEADER,
        DIB_RGB_COLORS, HALFTONE, HDC, HGDIOBJ, SRCCOPY,
    };
    use windows::Win32::System::DataExchange::{
        AddClipboardFormatListener, CloseClipboard, EmptyClipboard, GetClipboardData,
        GetClipboardSequenceNumber, IsClipboardFormatAvailable, OpenClipboard,
        RegisterClipboardFormatW, RemoveClipboardFormatListener, SetClipboardData,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
        PostMessageW, PostQuitMessage, RegisterClassW, TranslateMessage, HWND_MESSAGE, MSG,
        WM_CLIPBOARDUPDATE, WM_CLOSE, WM_DESTROY, WNDCLASSW,
    };

    const CF_DIB_ID: u32 = 8;
    const CF_UNICODETEXT_ID: u32 = 13;

    static LISTENER_APP: OnceLock<tauri::AppHandle> = OnceLock::new();
    static LISTENER_HWND: AtomicIsize = AtomicIsize::new(0);
    static LAST_WRITTEN_SEQ: AtomicU32 = AtomicU32::new(0);
    static LAST_WRITTEN_HASH: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    static LISTENER_STARTED: AtomicBool = AtomicBool::new(false);

    fn suppressed_hash_slot() -> &'static Mutex<Option<String>> {
        LAST_WRITTEN_HASH.get_or_init(|| Mutex::new(None))
    }

    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    struct GlobalLockGuard(HGLOBAL);
    impl Drop for GlobalLockGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = GlobalUnlock(self.0);
            }
        }
    }

    struct DcGuard(HDC);
    impl Drop for DcGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = DeleteDC(self.0);
            }
        }
    }

    struct SelectedObjGuard {
        hdc: HDC,
        prev: HGDIOBJ,
        owned: HGDIOBJ,
    }
    impl Drop for SelectedObjGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = SelectObject(self.hdc, self.prev);
                let _ = DeleteObject(self.owned);
            }
        }
    }

    fn wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn open_clipboard_with_retry() -> Option<ClipboardGuard> {
        for attempt in 0..5 {
            if unsafe { OpenClipboard(HWND(std::ptr::null_mut())) }.is_ok() {
                return Some(ClipboardGuard);
            }
            if attempt < 4 {
                std::thread::sleep(Duration::from_millis(15));
            }
        }
        None
    }

    #[allow(unsafe_op_in_unsafe_fn)]
    unsafe fn should_ignore_current_clipboard() -> bool {
        let exclude_name = wide_null("ExcludeClipboardContentFromMonitorProcessing");
        let exclude_fmt = RegisterClipboardFormatW(PCWSTR(exclude_name.as_ptr()));
        if exclude_fmt != 0 && IsClipboardFormatAvailable(exclude_fmt).is_ok() {
            return true;
        }

        let viewer_ignore_name = wide_null("Clipboard Viewer Ignore");
        let viewer_ignore_fmt = RegisterClipboardFormatW(PCWSTR(viewer_ignore_name.as_ptr()));
        if viewer_ignore_fmt != 0 && IsClipboardFormatAvailable(viewer_ignore_fmt).is_ok() {
            return true;
        }

        let history_name = wide_null("CanIncludeInClipboardHistory");
        let history_fmt = RegisterClipboardFormatW(PCWSTR(history_name.as_ptr()));
        if history_fmt != 0 && IsClipboardFormatAvailable(history_fmt).is_ok() {
            let Ok(handle) = GetClipboardData(history_fmt) else {
                return true;
            };
            let hglobal = HGLOBAL(handle.0);
            let ptr = GlobalLock(hglobal) as *const u32;
            if ptr.is_null() {
                return true;
            }
            let _lock = GlobalLockGuard(hglobal);
            let allowed = std::ptr::read_unaligned(ptr);
            if allowed == 0 {
                return true;
            }
        }

        false
    }

    #[allow(unsafe_op_in_unsafe_fn)]
    unsafe fn read_clipboard_unicode_text() -> Option<String> {
        if IsClipboardFormatAvailable(CF_UNICODETEXT_ID).is_err() {
            return None;
        }
        let handle = GetClipboardData(CF_UNICODETEXT_ID).ok()?;
        let hglobal = HGLOBAL(handle.0);
        let byte_len = GlobalSize(hglobal);
        if byte_len < 2 || byte_len > (MAX_ITEM_CHARS + 2) * 4 {
            return None;
        }
        let ptr = GlobalLock(hglobal) as *const u16;
        if ptr.is_null() {
            return None;
        }
        let _lock = GlobalLockGuard(hglobal);
        let max_u16 = byte_len / 2;
        let slice = std::slice::from_raw_parts(ptr, max_u16);
        let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        Some(String::from_utf16_lossy(&slice[..end]))
    }

    #[allow(unsafe_op_in_unsafe_fn)]
    unsafe fn read_clipboard_dib() -> Option<Vec<u8>> {
        if IsClipboardFormatAvailable(CF_DIB_ID).is_err() {
            return None;
        }
        let handle = GetClipboardData(CF_DIB_ID).ok()?;
        let hglobal = HGLOBAL(handle.0);
        let byte_len = GlobalSize(hglobal);
        if byte_len < MIN_DIB_BYTES || byte_len > MAX_DIB_BYTES {
            return None;
        }
        let ptr = GlobalLock(hglobal) as *const u8;
        if ptr.is_null() {
            return None;
        }
        let _lock = GlobalLockGuard(hglobal);
        let slice = std::slice::from_raw_parts(ptr, byte_len);
        Some(slice.to_vec())
    }

    fn compute_thumb_dims(src_w: u32, src_h: u32) -> (u32, u32) {
        let scale_w = THUMB_MAX_WIDTH as f64 / src_w.max(1) as f64;
        let scale_h = THUMB_MAX_HEIGHT as f64 / src_h.max(1) as f64;
        let scale = scale_w.min(scale_h).min(1.0);
        let dst_w = ((src_w as f64 * scale).round() as u32).clamp(1, THUMB_MAX_WIDTH);
        let dst_h = ((src_h as f64 * scale).round() as u32).clamp(1, THUMB_MAX_HEIGHT);
        (dst_w, dst_h)
    }

    fn generate_thumb_bmp_gdi(dib: &[u8], info: &DibHeaderInfo) -> Result<Vec<u8>, String> {
        let (dst_w, dst_h) = compute_thumb_dims(info.width, info.height);
        let stride = ((dst_w as usize * 3) + 3) & !3;
        let img_bytes_len = stride
            .checked_mul(dst_h as usize)
            .ok_or_else(|| "thumb_overflow".to_string())?;

        let dst_header = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: dst_w as i32,
            biHeight: dst_h as i32,
            biPlanes: 1,
            biBitCount: 24,
            biCompression: BI_RGB,
            biSizeImage: img_bytes_len as u32,
            ..Default::default()
        };
        let dst_bmi = BITMAPINFO {
            bmiHeader: dst_header,
            bmiColors: [Default::default()],
        };

        unsafe {
            let hdc = CreateCompatibleDC(HDC(std::ptr::null_mut()));
            if hdc.is_invalid() {
                return Err("CreateCompatibleDC failed".to_string());
            }
            let _dc_guard = DcGuard(hdc);

            let mut bits_ptr: *mut c_void = std::ptr::null_mut();
            let hbmp = CreateDIBSection(hdc, &dst_bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0)
                .map_err(|e| format!("CreateDIBSection failed: {e}"))?;
            if bits_ptr.is_null() {
                let _ = DeleteObject(HGDIOBJ(hbmp.0));
                return Err("CreateDIBSection returned null buffer".to_string());
            }

            let prev_obj = SelectObject(hdc, HGDIOBJ(hbmp.0));
            let _sel_guard = SelectedObjGuard {
                hdc,
                prev: prev_obj,
                owned: HGDIOBJ(hbmp.0),
            };

            let _ = SetStretchBltMode(hdc, HALFTONE);
            let _ = SetBrushOrgEx(hdc, 0, 0, None);

            let src_bmi_ptr = dib.as_ptr() as *const BITMAPINFO;
            let src_bits_ptr = dib.as_ptr().add(info.pixel_offset) as *const c_void;
            let drawn = StretchDIBits(
                hdc,
                0,
                0,
                dst_w as i32,
                dst_h as i32,
                0,
                0,
                info.width as i32,
                info.height as i32,
                Some(src_bits_ptr),
                src_bmi_ptr,
                DIB_RGB_COLORS,
                SRCCOPY,
            );
            let _ = GdiFlush();
            if drawn <= 0 {
                return Err("StretchDIBits failed".to_string());
            }

            let pixels = std::slice::from_raw_parts(bits_ptr as *const u8, img_bytes_len);
            let hdr_size = 40u32;
            let bf_off_bits = 14u32 + hdr_size;
            let bf_size = bf_off_bits + img_bytes_len as u32;

            let mut bmp = Vec::with_capacity(bf_size as usize);
            bmp.extend_from_slice(b"BM");
            bmp.extend_from_slice(&bf_size.to_le_bytes());
            bmp.extend_from_slice(&0u16.to_le_bytes());
            bmp.extend_from_slice(&0u16.to_le_bytes());
            bmp.extend_from_slice(&bf_off_bits.to_le_bytes());
            bmp.extend_from_slice(&hdr_size.to_le_bytes());
            bmp.extend_from_slice(&(dst_w as i32).to_le_bytes());
            bmp.extend_from_slice(&(dst_h as i32).to_le_bytes());
            bmp.extend_from_slice(&1u16.to_le_bytes());
            bmp.extend_from_slice(&24u16.to_le_bytes());
            bmp.extend_from_slice(&BI_RGB.to_le_bytes());
            bmp.extend_from_slice(&(img_bytes_len as u32).to_le_bytes());
            bmp.extend_from_slice(&0i32.to_le_bytes());
            bmp.extend_from_slice(&0i32.to_le_bytes());
            bmp.extend_from_slice(&0u32.to_le_bytes());
            bmp.extend_from_slice(&0u32.to_le_bytes());
            bmp.extend_from_slice(pixels);
            Ok(bmp)
        }
    }

    pub fn write_clipboard_unicode_text(text: &str) -> Result<(), String> {
        let wide = wide_null(text);
        let byte_len = wide.len() * std::mem::size_of::<u16>();

        unsafe {
            let Some(_guard) = open_clipboard_with_retry() else {
                return Err("Clipboard is busy".to_string());
            };
            if let Err(err) = EmptyClipboard() {
                return Err(format!("EmptyClipboard failed: {err}"));
            }
            let hmem = GlobalAlloc(GMEM_MOVEABLE, byte_len)
                .map_err(|e| format!("GlobalAlloc failed: {e}"))?;
            let dst = GlobalLock(hmem) as *mut u16;
            if dst.is_null() {
                let _ = GlobalFree(hmem);
                return Err("GlobalLock failed".to_string());
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
            let _ = GlobalUnlock(hmem);

            if let Err(err) = SetClipboardData(CF_UNICODETEXT_ID, HANDLE(hmem.0)) {
                let _ = GlobalFree(hmem);
                return Err(format!("SetClipboardData failed: {err}"));
            }

            let seq = GetClipboardSequenceNumber();
            LAST_WRITTEN_SEQ.store(seq, Ordering::SeqCst);
        }
        Ok(())
    }

    pub fn write_clipboard_dib(dib: &[u8], content_hash: Option<&str>) -> Result<(), String> {
        if dib.len() < MIN_DIB_BYTES || dib.len() > MAX_DIB_BYTES {
            return Err("invalid_dib_size".to_string());
        }
        if let Ok(mut slot) = suppressed_hash_slot().lock() {
            *slot = content_hash.map(|h| h.to_string());
        }

        unsafe {
            let Some(_guard) = open_clipboard_with_retry() else {
                return Err("Clipboard is busy".to_string());
            };
            if let Err(err) = EmptyClipboard() {
                return Err(format!("EmptyClipboard failed: {err}"));
            }
            let hmem = GlobalAlloc(GMEM_MOVEABLE, dib.len())
                .map_err(|e| format!("GlobalAlloc failed: {e}"))?;
            let dst = GlobalLock(hmem) as *mut u8;
            if dst.is_null() {
                let _ = GlobalFree(hmem);
                return Err("GlobalLock failed".to_string());
            }
            std::ptr::copy_nonoverlapping(dib.as_ptr(), dst, dib.len());
            let _ = GlobalUnlock(hmem);

            // On success Windows owns `hmem` — do NOT call GlobalFree.
            if let Err(err) = SetClipboardData(CF_DIB_ID, HANDLE(hmem.0)) {
                let _ = GlobalFree(hmem);
                return Err(format!("SetClipboardData failed: {err}"));
            }

            let seq = GetClipboardSequenceNumber();
            LAST_WRITTEN_SEQ.store(seq, Ordering::SeqCst);
        }
        Ok(())
    }

    enum CapturedClipboard {
        Text(String),
        Image(Vec<u8>),
    }

    fn handle_clipboard_update() {
        let Some(app) = LISTENER_APP.get() else {
            return;
        };
        let Some(state) = app.try_state::<ClipboardState>() else {
            return;
        };

        let cur_seq = unsafe { GetClipboardSequenceNumber() };
        let last_seq = LAST_WRITTEN_SEQ.load(Ordering::SeqCst);
        if cur_seq != 0 && cur_seq == last_seq {
            return;
        }

        let is_paused = state.0.lock().map(|g| g.paused).unwrap_or(false);
        if is_paused {
            return;
        }

        let captured = {
            let Some(_guard) = open_clipboard_with_retry() else {
                return;
            };
            unsafe {
                if should_ignore_current_clipboard() {
                    return;
                }
                if let Some(text) = read_clipboard_unicode_text() {
                    if !text.trim().is_empty() {
                        Some(CapturedClipboard::Text(text))
                    } else {
                        read_clipboard_dib().map(CapturedClipboard::Image)
                    }
                } else {
                    read_clipboard_dib().map(CapturedClipboard::Image)
                }
            }
        };

        let Some(payload) = captured else {
            return;
        };

        let changed = match payload {
            CapturedClipboard::Text(text) => {
                if let Ok(mut store) = state.0.lock() {
                    store.next_seq = store.next_seq.wrapping_add(1);
                    let seq = store.next_seq;
                    let did_change =
                        upsert_clipboard_item(&mut store.items, &text, now_epoch_ms(), seq);
                    if did_change {
                        persist_store(&store);
                    }
                    did_change
                } else {
                    false
                }
            }
            CapturedClipboard::Image(dib) => {
                let Ok(info) = parse_dib_header(&dib) else {
                    return;
                };
                let hash = fnv1a_64_hex(&dib);
                if let Ok(mut slot) = suppressed_hash_slot().lock() {
                    if slot.as_deref() == Some(hash.as_str()) {
                        *slot = None;
                        return;
                    }
                }

                let (dir_opt, now_ms, seq, already_exists) = {
                    let Ok(mut store) = state.0.lock() else {
                        return;
                    };
                    let exists = store.items.iter().any(|item| {
                        item.is_image() && item.content_hash.as_deref() == Some(hash.as_str())
                    });
                    if exists {
                        if let Some(item) = store.items.iter_mut().find(|i| {
                            i.is_image() && i.content_hash.as_deref() == Some(hash.as_str())
                        }) {
                            item.created_at_ms = now_epoch_ms();
                        }
                        let evicted = sort_and_trim_items(&mut store.items);
                        persist_store(&store);
                        if let Some(ref d) = store.app_data_dir {
                            for id in evicted {
                                remove_clipboard_image_files(d, &id);
                            }
                        }
                        (None, 0, 0, true)
                    } else {
                        store.next_seq = store.next_seq.wrapping_add(1);
                        (store.app_data_dir.clone(), now_epoch_ms(), store.next_seq, false)
                    }
                };

                if already_exists {
                    emit_clipboard_updated_if_visible(app);
                    return;
                }

                let Some(dir) = dir_opt else {
                    return;
                };
                let image_id = format!("clip_{now_ms}_{seq}");
                let Ok(thumb_bmp) = generate_thumb_bmp_gdi(&dib, &info) else {
                    return;
                };
                if write_bytes_atomic(&dib_file_path(&dir, &image_id), &dib).is_err() {
                    return;
                }
                if write_bytes_atomic(&thumb_file_path(&dir, &image_id), &thumb_bmp).is_err() {
                    remove_clipboard_image_files(&dir, &image_id);
                    return;
                }

                let (inserted, evicted) = if let Ok(mut store) = state.0.lock() {
                    let (did_insert, ev) = upsert_clipboard_image_item(
                        &mut store.items,
                        image_id.clone(),
                        info.width,
                        info.height,
                        dib.len() as u64,
                        hash,
                        now_ms,
                        seq,
                    );
                    persist_store(&store);
                    (did_insert, ev)
                } else {
                    (false, Vec::new())
                };

                if !inserted {
                    remove_clipboard_image_files(&dir, &image_id);
                }
                for ev_id in evicted {
                    remove_clipboard_image_files(&dir, &ev_id);
                }
                true
            }
        };

        if changed {
            emit_clipboard_updated_if_visible(app);
        }
    }

    #[allow(unsafe_op_in_unsafe_fn)]
    unsafe extern "system" fn clipboard_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_CLIPBOARDUPDATE => {
                handle_clipboard_update();
                LRESULT(0)
            }
            WM_CLOSE => {
                let _ = RemoveClipboardFormatListener(hwnd);
                let _ = DestroyWindow(hwnd);
                LRESULT(0)
            }
            WM_DESTROY => {
                LISTENER_HWND.store(0, Ordering::SeqCst);
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    pub fn start(app: tauri::AppHandle) {
        if LISTENER_STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = LISTENER_APP.set(app);

        std::thread::Builder::new()
            .name("slate-clipboard-listener".to_string())
            .spawn(move || unsafe {
                let class_name = wide_null("SlateClipboardListenerClass");
                let hinstance = match GetModuleHandleW(PCWSTR::null()) {
                    Ok(h) => h,
                    Err(_) => return,
                };
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(clipboard_wnd_proc),
                    hInstance: hinstance.into(),
                    lpszClassName: PCWSTR(class_name.as_ptr()),
                    ..Default::default()
                };
                RegisterClassW(&wc);

                let Ok(hwnd) = CreateWindowExW(
                    Default::default(),
                    PCWSTR(class_name.as_ptr()),
                    PCWSTR::null(),
                    Default::default(),
                    0,
                    0,
                    0,
                    0,
                    HWND_MESSAGE,
                    None,
                    hinstance,
                    None::<*const c_void>,
                ) else {
                    return;
                };

                LISTENER_HWND.store(hwnd.0 as isize, Ordering::SeqCst);
                if AddClipboardFormatListener(hwnd).is_err() {
                    let _ = DestroyWindow(hwnd);
                    LISTENER_HWND.store(0, Ordering::SeqCst);
                    return;
                }

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, HWND(std::ptr::null_mut()), 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            })
            .ok();
    }

    pub fn stop() {
        let raw = LISTENER_HWND.load(Ordering::SeqCst);
        if raw != 0 {
            let hwnd = HWND(raw as *mut c_void);
            unsafe {
                let _ = PostMessageW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0));
            }
        }
    }
}

#[cfg(not(windows))]
mod win_listener {
    pub fn write_clipboard_unicode_text(_text: &str) -> Result<(), String> {
        Err("Clipboard manager is only supported on Windows".to_string())
    }
    pub fn write_clipboard_dib(_dib: &[u8], _content_hash: Option<&str>) -> Result<(), String> {
        Err("Clipboard manager is only supported on Windows".to_string())
    }
    pub fn start(_app: tauri::AppHandle) {}
    pub fn stop() {}
}

pub fn init_clipboard_manager(app: &tauri::AppHandle) {
    let dir = app.path().app_data_dir().ok();
    let loaded = dir
        .as_deref()
        .map(load_snapshot_from_dir)
        .unwrap_or_default();

    if let Some(state) = app.try_state::<ClipboardState>() {
        if let Ok(mut store) = state.0.lock() {
            store.items = loaded.items;
            store.paused = loaded.paused;
            store.app_data_dir = dir;
        }
    }

    win_listener::start(app.clone());
}

pub fn stop_clipboard_listener() {
    win_listener::stop();
}

pub(crate) fn read_clipboard_image_bmp_bytes(
    app: &tauri::AppHandle,
    image_id: &str,
) -> Result<Vec<u8>, String> {
    let clean = image_id.trim();
    if !is_valid_clip_image_id(clean) {
        return Err("invalid_image_id".to_string());
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let dib = fs::read(dib_file_path(&dir, clean)).map_err(|_| "not_found".to_string())?;
    wrap_dib_as_bmp(&dib)
}

pub(crate) fn store_and_write_text_to_clipboard(
    app: &tauri::AppHandle,
    state: &ClipboardState,
    text: &str,
) -> Result<(), String> {
    if text.trim().is_empty() {
        return Ok(());
    }
    win_listener::write_clipboard_unicode_text(text)?;
    let changed = if let Ok(mut store) = state.0.lock() {
        store.next_seq = store.next_seq.wrapping_add(1);
        let seq = store.next_seq;
        let did_change = upsert_clipboard_item(&mut store.items, text, now_epoch_ms(), seq);
        if did_change {
            persist_store(&store);
        }
        did_change
    } else {
        false
    };
    if changed {
        emit_clipboard_updated_if_visible(app);
    }
    Ok(())
}

#[tauri::command]
pub fn get_clipboard_history(state: tauri::State<'_, ClipboardState>) -> ClipboardSnapshot {
    state
        .0
        .lock()
        .map(|s| s.snapshot())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn get_clipboard_image_preview(
    app: tauri::AppHandle,
    image_id: String,
    full: Option<bool>,
) -> Result<String, String> {
    let clean = image_id.trim().to_string();
    if !is_valid_clip_image_id(&clean) {
        return Err("invalid_image_id".to_string());
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let want_full = full.unwrap_or(false);

    tauri::async_runtime::spawn_blocking(move || {
        let bmp_bytes = if want_full {
            let dib = fs::read(dib_file_path(&dir, &clean))
                .map_err(|_| "not_found".to_string())?;
            wrap_dib_as_bmp(&dib)?
        } else {
            fs::read(thumb_file_path(&dir, &clean))
                .map_err(|_| "not_found".to_string())?
        };
        Ok(format!(
            "data:image/bmp;base64,{}",
            crate::system_app::encode_base64(&bmp_bytes)
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn copy_clipboard_item(
    app: tauri::AppHandle,
    state: tauri::State<'_, ClipboardState>,
    id: String,
    hide_main: Option<bool>,
    auto_paste: Option<bool>,
) -> Result<(), String> {
    let (item, dir_opt) = {
        let mut store = state
            .0
            .lock()
            .map_err(|_| "ClipboardState lock poisoned".to_string())?;
        let found = store
            .items
            .iter_mut()
            .find(|i| i.id == id)
            .ok_or_else(|| "Clipboard item not found".to_string())?;
        if !found.pinned {
            found.created_at_ms = now_epoch_ms();
        }
        let cloned = found.clone();
        let _ = sort_and_trim_items(&mut store.items);
        persist_store(&store);
        (cloned, store.app_data_dir.clone())
    };

    if item.is_image() {
        let image_id = item
            .image_id
            .clone()
            .ok_or_else(|| "Missing image id".to_string())?;
        if !is_valid_clip_image_id(&image_id) {
            return Err("invalid_image_id".to_string());
        }
        let dir = dir_opt.ok_or_else(|| "App data dir unavailable".to_string())?;
        let content_hash = item.content_hash.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let dib = fs::read(dib_file_path(&dir, &image_id))
                .map_err(|_| "Clipboard image file missing".to_string())?;
            win_listener::write_clipboard_dib(&dib, content_hash.as_deref())
        })
        .await
        .map_err(|e| e.to_string())??;
    } else {
        win_listener::write_clipboard_unicode_text(&item.text)?;
    }

    if auto_paste.unwrap_or(false) {
        crate::quick_capture::hide_and_paste_to_previous(&app);
    } else if hide_main.unwrap_or(false) {
        crate::system_app::hide_main_window_to_tray(&app);
    }
    Ok(())
}

#[tauri::command]
pub fn toggle_pin_clipboard_item(
    state: tauri::State<'_, ClipboardState>,
    id: String,
) -> Result<ClipboardSnapshot, String> {
    let mut store = state
        .0
        .lock()
        .map_err(|_| "ClipboardState lock poisoned".to_string())?;
    if toggle_pin_item(&mut store.items, &id) {
        persist_store(&store);
    }
    Ok(store.snapshot())
}

#[tauri::command]
pub fn delete_clipboard_item(
    state: tauri::State<'_, ClipboardState>,
    id: String,
) -> Result<ClipboardSnapshot, String> {
    let mut store = state
        .0
        .lock()
        .map_err(|_| "ClipboardState lock poisoned".to_string())?;
    if let Some(img_id_opt) = delete_item(&mut store.items, &id) {
        persist_store(&store);
        if let (Some(dir), Some(img_id)) = (store.app_data_dir.as_ref(), img_id_opt) {
            remove_clipboard_image_files(dir, &img_id);
        }
    }
    Ok(store.snapshot())
}

#[tauri::command]
pub fn clear_clipboard_history(
    state: tauri::State<'_, ClipboardState>,
) -> Result<ClipboardSnapshot, String> {
    let mut store = state
        .0
        .lock()
        .map_err(|_| "ClipboardState lock poisoned".to_string())?;
    let (changed, removed_images) = clear_unpinned_items(&mut store.items);
    if changed {
        persist_store(&store);
        if let Some(ref dir) = store.app_data_dir {
            for img_id in removed_images {
                remove_clipboard_image_files(dir, &img_id);
            }
        }
    }
    Ok(store.snapshot())
}

#[tauri::command]
pub fn set_clipboard_paused(
    state: tauri::State<'_, ClipboardState>,
    paused: bool,
) -> Result<ClipboardSnapshot, String> {
    let mut store = state
        .0
        .lock()
        .map_err(|_| "ClipboardState lock poisoned".to_string())?;
    if store.paused != paused {
        store.paused = paused;
        persist_store(&store);
    }
    Ok(store.snapshot())
}

#[cfg(test)]
mod tests {
    use super::{
        clear_unpinned_items, fnv1a_64_hex, is_valid_clip_image_id, toggle_pin_item,
        upsert_clipboard_image_item, upsert_clipboard_item, wrap_dib_as_bmp, ClipboardItem,
        BI_BITFIELDS, BI_RGB, MAX_ITEM_CHARS, MAX_UNPINNED_IMAGES, MAX_UNPINNED_ITEMS,
    };

    fn make_dib(bi_size: u32, w: i32, h: i32, bit_count: u16, compression: u32, extra_bytes: usize) -> Vec<u8> {
        let mut dib = vec![0u8; bi_size as usize + extra_bytes];
        dib[0..4].copy_from_slice(&bi_size.to_le_bytes());
        dib[4..8].copy_from_slice(&w.to_le_bytes());
        dib[8..12].copy_from_slice(&h.to_le_bytes());
        dib[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib[14..16].copy_from_slice(&bit_count.to_le_bytes());
        dib[16..20].copy_from_slice(&compression.to_le_bytes());
        dib
    }

    #[test]
    fn deduplicates_preserving_pin_and_order() {
        let mut items: Vec<ClipboardItem> = Vec::new();
        assert!(upsert_clipboard_item(&mut items, "first", 100, 1));
        assert!(upsert_clipboard_item(&mut items, "second", 200, 2));
        let first_id = items.iter().find(|i| i.text == "first").unwrap().id.clone();
        assert!(toggle_pin_item(&mut items, &first_id));

        assert!(upsert_clipboard_item(&mut items, "first", 500, 3));
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].text, "first");
        assert!(items[0].pinned);
        assert_eq!(items[0].id, first_id);
        assert_eq!(items[0].created_at_ms, 500);
        assert_eq!(items[1].text, "second");
    }

    #[test]
    fn trims_unpinned_to_50_without_evicting_pinned() {
        let mut items: Vec<ClipboardItem> = Vec::new();
        assert!(upsert_clipboard_item(&mut items, "keep-me", 1, 1));
        let keep_id = items[0].id.clone();
        assert!(toggle_pin_item(&mut items, &keep_id));

        for i in 0..60u64 {
            assert!(upsert_clipboard_item(&mut items, &format!("item-{i}"), 100 + i, 10 + i));
        }

        let pinned_count = items.iter().filter(|i| i.pinned).count();
        let unpinned_count = items.iter().filter(|i| !i.pinned).count();
        assert_eq!(pinned_count, 1);
        assert_eq!(unpinned_count, MAX_UNPINNED_ITEMS);
        assert_eq!(items[0].text, "keep-me");
        assert_eq!(items[1].text, "item-59");
    }

    #[test]
    fn filters_empty_whitespace_and_oversized_strings() {
        let mut items: Vec<ClipboardItem> = Vec::new();
        assert!(!upsert_clipboard_item(&mut items, "", 1, 1));
        assert!(!upsert_clipboard_item(&mut items, "   \n\t  ", 2, 2));
        let too_big = "a".repeat(MAX_ITEM_CHARS + 1);
        assert!(!upsert_clipboard_item(&mut items, &too_big, 3, 3));
        assert!(items.is_empty());

        let exact = "b".repeat(MAX_ITEM_CHARS);
        assert!(upsert_clipboard_item(&mut items, &exact, 4, 4));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].char_count, MAX_ITEM_CHARS);
    }

    #[test]
    fn clear_unpinned_keeps_pinned_items() {
        let mut items: Vec<ClipboardItem> = Vec::new();
        upsert_clipboard_item(&mut items, "pinned", 10, 1);
        let pin_id = items[0].id.clone();
        toggle_pin_item(&mut items, &pin_id);
        upsert_clipboard_item(&mut items, "temp1", 20, 2);
        upsert_clipboard_item(&mut items, "temp2", 30, 3);

        let (changed, removed_imgs) = clear_unpinned_items(&mut items);
        assert!(changed);
        assert!(removed_imgs.is_empty());
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].text, "pinned");
        assert!(!clear_unpinned_items(&mut items).0);
    }

    #[test]
    fn fnv1a_hash_and_image_deduplication_lifts_existing() {
        let h1 = fnv1a_64_hex(b"hello-dib");
        let h2 = fnv1a_64_hex(b"hello-dib");
        let h3 = fnv1a_64_hex(b"other-dib");
        assert_eq!(h1.len(), 16);
        assert_eq!(h1, h2);
        assert_ne!(h1, h3);

        let mut items: Vec<ClipboardItem> = Vec::new();
        let (ins1, _) = upsert_clipboard_image_item(
            &mut items,
            "clip_100_1".to_string(),
            640,
            480,
            1024,
            h1.clone(),
            100,
            1,
        );
        assert!(ins1);
        upsert_clipboard_image_item(
            &mut items,
            "clip_200_2".to_string(),
            800,
            600,
            2048,
            h3,
            200,
            2,
        );
        let (ins_dup, _) = upsert_clipboard_image_item(
            &mut items,
            "clip_300_3".to_string(),
            640,
            480,
            1024,
            h1,
            300,
            3,
        );
        assert!(!ins_dup);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].image_id.as_deref(), Some("clip_100_1"));
        assert_eq!(items[0].created_at_ms, 300);
    }

    #[test]
    fn validates_clip_image_id_against_path_traversal() {
        assert!(is_valid_clip_image_id("clip_170000_1"));
        assert!(is_valid_clip_image_id("clip-abc-9"));
        assert!(!is_valid_clip_image_id("../evil"));
        assert!(!is_valid_clip_image_id("..\\evil"));
        assert!(!is_valid_clip_image_id("dir/clip_1"));
        assert!(!is_valid_clip_image_id("clip_1.dib"));
        assert!(!is_valid_clip_image_id("a"));
        assert!(!is_valid_clip_image_id(&"x".repeat(81)));
    }

    #[test]
    fn wraps_dib_with_accurate_14_byte_bmp_header_for_rgb_and_bitfields() {
        let rgb24 = make_dib(40, 2, 2, 24, BI_RGB, 16);
        let bmp24 = wrap_dib_as_bmp(&rgb24).expect("valid 24-bit DIB");
        assert_eq!(&bmp24[0..2], b"BM");
        assert_eq!(u32::from_le_bytes(bmp24[2..6].try_into().unwrap()), 14 + rgb24.len() as u32);
        assert_eq!(u32::from_le_bytes(bmp24[10..14].try_into().unwrap()), 14 + 40);

        let bf32 = make_dib(40, 4, -4, 32, BI_BITFIELDS, 12 + 64);
        let bmp32 = wrap_dib_as_bmp(&bf32).expect("valid 32-bit BI_BITFIELDS DIB");
        assert_eq!(u32::from_le_bytes(bmp32[10..14].try_into().unwrap()), 14 + 40 + 12);

        let v5 = make_dib(124, 2, 2, 32, BI_BITFIELDS, 16);
        let bmp_v5 = wrap_dib_as_bmp(&v5).expect("valid BITMAPV5HEADER DIB");
        assert_eq!(u32::from_le_bytes(bmp_v5[10..14].try_into().unwrap()), 14 + 124);

        assert!(wrap_dib_as_bmp(&[0u8; 10]).is_err());
    }

    #[test]
    fn evicts_oldest_unpinned_images_beyond_count_and_byte_limits() {
        let mut items: Vec<ClipboardItem> = Vec::new();
        let mut all_evicted = Vec::new();

        for i in 0..20u64 {
            let (_, ev) = upsert_clipboard_image_item(
                &mut items,
                format!("clip_{i}_1"),
                100,
                100,
                1024,
                format!("{i:016x}"),
                100 + i,
                i,
            );
            all_evicted.extend(ev);
        }
        assert_eq!(items.iter().filter(|i| i.is_image()).count(), MAX_UNPINNED_IMAGES);
        assert_eq!(all_evicted.len(), 5);

        let mut big_items: Vec<ClipboardItem> = Vec::new();
        let (_, ev_big) = upsert_clipboard_image_item(
            &mut big_items,
            "clip_old_big".to_string(),
            4000,
            2000,
            50 * 1024 * 1024,
            "aaaaaaaaaaaaaaaa".to_string(),
            10,
            1,
        );
        assert!(ev_big.is_empty());
        let (_, ev_big2) = upsert_clipboard_image_item(
            &mut big_items,
            "clip_new_big".to_string(),
            4000,
            2000,
            50 * 1024 * 1024,
            "bbbbbbbbbbbbbbbb".to_string(),
            20,
            2,
        );
        assert_eq!(ev_big2, vec!["clip_old_big".to_string()]);
        assert_eq!(big_items.len(), 1);
        assert_eq!(big_items[0].image_id.as_deref(), Some("clip_new_big"));
    }
}
