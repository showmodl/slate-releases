//! Event-driven Clipboard History Manager for Slate v1.8.0.
//! Uses a message-only Win32 window (HWND_MESSAGE + AddClipboardFormatListener + GetMessageW)
//! so idle CPU usage is strictly 0%. Skips password-manager exclusion formats automatically.

use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

const CLIPBOARD_FILE_NAME: &str = "clipboard_history.json";
pub const MAX_UNPINNED_ITEMS: usize = 50;
pub const MAX_PINNED_ITEMS: usize = 30;
pub const MAX_ITEM_CHARS: usize = 100_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardItem {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub created_at_ms: u64,
    #[serde(default)]
    pub char_count: usize,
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
    pub fn snapshot_items(&self) -> Vec<ClipboardItem> {
        self.0
            .lock()
            .map(|s| s.items.clone())
            .unwrap_or_default()
    }

    pub fn replace_items(&self, app: &tauri::AppHandle, raw_items: Vec<ClipboardItem>) {
        let mut cleaned = Vec::new();
        for (idx, mut item) in raw_items.into_iter().enumerate() {
            if item.text.trim().is_empty() {
                continue;
            }
            let char_count = item.text.chars().count();
            if char_count == 0 || char_count > MAX_ITEM_CHARS {
                continue;
            }
            item.char_count = char_count;
            if item.id.trim().is_empty() {
                item.id = format!("clip-{}-{idx}", item.created_at_ms);
            }
            cleaned.push(item);
        }
        sort_and_trim_items(&mut cleaned);

        if let Ok(mut store) = self.0.lock() {
            store.items = cleaned;
            persist_store(&store);
        }

        if let Some(win) = app.get_webview_window("quick_capture") {
            if win.is_visible().unwrap_or(false) {
                let _ = app.emit_to("quick_capture", "slate://clipboard-updated", ());
            }
        }
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sort_and_trim_items(items: &mut Vec<ClipboardItem>) {
    items.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.created_at_ms.cmp(&a.created_at_ms))
    });

    let mut pinned_count = 0usize;
    let mut unpinned_count = 0usize;
    items.retain(|item| {
        if item.pinned {
            if pinned_count < MAX_PINNED_ITEMS {
                pinned_count += 1;
                true
            } else {
                false
            }
        } else if unpinned_count < MAX_UNPINNED_ITEMS {
            unpinned_count += 1;
            true
        } else {
            false
        }
    });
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

    if let Some(existing) = items.iter_mut().find(|item| item.text == raw_text) {
        existing.created_at_ms = now_ms;
        existing.char_count = char_count;
    } else {
        items.push(ClipboardItem {
            id: format!("clip-{now_ms}-{seq}"),
            text: raw_text.to_string(),
            pinned: false,
            created_at_ms: now_ms,
            char_count,
        });
    }

    sort_and_trim_items(items);
    true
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

    sort_and_trim_items(items);
    true
}

pub fn delete_item(items: &mut Vec<ClipboardItem>, id: &str) -> bool {
    let before = items.len();
    items.retain(|item| item.id != id);
    items.len() != before
}

pub fn clear_unpinned_items(items: &mut Vec<ClipboardItem>) -> bool {
    let before = items.len();
    items.retain(|item| item.pinned);
    items.len() != before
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
        item.char_count = item.text.chars().count();
    }
    snap.items
        .retain(|item| !item.text.trim().is_empty() && item.char_count <= MAX_ITEM_CHARS);
    sort_and_trim_items(&mut snap.items);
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
    use super::{now_epoch_ms, persist_store, upsert_clipboard_item, ClipboardState, MAX_ITEM_CHARS};
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering};
    use std::sync::OnceLock;
    use std::time::Duration;
    use tauri::{Emitter, Manager};
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        GlobalFree, HANDLE, HGLOBAL, HWND, LPARAM, LRESULT, WPARAM,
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

    const CF_UNICODETEXT_ID: u32 = 13;

    static LISTENER_APP: OnceLock<tauri::AppHandle> = OnceLock::new();
    static LISTENER_HWND: AtomicIsize = AtomicIsize::new(0);
    static LAST_WRITTEN_SEQ: AtomicU32 = AtomicU32::new(0);
    static LISTENER_STARTED: AtomicBool = AtomicBool::new(false);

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

    fn wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn open_clipboard_with_retry() -> Option<ClipboardGuard> {
        for attempt in 0..3 {
            if unsafe { OpenClipboard(HWND(std::ptr::null_mut())) }.is_ok() {
                return Some(ClipboardGuard);
            }
            if attempt < 2 {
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

    pub fn write_clipboard_unicode_text(text: &str) -> Result<(), String> {
        let wide = wide_null(text);
        let byte_len = wide.len() * std::mem::size_of::<u16>();

        unsafe {
            let hmem = GlobalAlloc(GMEM_MOVEABLE, byte_len)
                .map_err(|e| format!("GlobalAlloc failed: {e}"))?;
            let dst = GlobalLock(hmem) as *mut u16;
            if dst.is_null() {
                let _ = GlobalFree(hmem);
                return Err("GlobalLock failed".to_string());
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
            let _ = GlobalUnlock(hmem);

            let Some(_guard) = open_clipboard_with_retry() else {
                let _ = GlobalFree(hmem);
                return Err("Clipboard is busy".to_string());
            };
            if let Err(err) = EmptyClipboard() {
                let _ = GlobalFree(hmem);
                return Err(format!("EmptyClipboard failed: {err}"));
            }
            if let Err(err) = SetClipboardData(CF_UNICODETEXT_ID, HANDLE(hmem.0)) {
                let _ = GlobalFree(hmem);
                return Err(format!("SetClipboardData failed: {err}"));
            }

            // Record sequence number so WM_CLIPBOARDUPDATE ignores our own write.
            let seq = GetClipboardSequenceNumber();
            LAST_WRITTEN_SEQ.store(seq, Ordering::SeqCst);
        }
        Ok(())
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
                read_clipboard_unicode_text()
            }
        };

        let Some(text) = captured else {
            return;
        };

        let changed = if let Ok(mut store) = state.0.lock() {
            store.next_seq = store.next_seq.wrapping_add(1);
            let seq = store.next_seq;
            let did_change = upsert_clipboard_item(&mut store.items, &text, now_epoch_ms(), seq);
            if did_change {
                persist_store(&store);
            }
            did_change
        } else {
            false
        };

        if changed
            && app
                .get_webview_window("quick_capture")
                .is_some_and(|w| w.is_visible().unwrap_or(false))
        {
            let _ = app.emit_to("quick_capture", "slate://clipboard-updated", ());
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

#[tauri::command]
pub fn get_clipboard_history(state: tauri::State<'_, ClipboardState>) -> ClipboardSnapshot {
    state
        .0
        .lock()
        .map(|s| s.snapshot())
        .unwrap_or_default()
}

#[tauri::command]
pub fn copy_clipboard_item(
    app: tauri::AppHandle,
    state: tauri::State<'_, ClipboardState>,
    id: String,
    hide_main: Option<bool>,
) -> Result<(), String> {
    let text = {
        let guard = state
            .0
            .lock()
            .map_err(|_| "ClipboardState lock poisoned".to_string())?;
        guard
            .items
            .iter()
            .find(|item| item.id == id)
            .map(|item| item.text.clone())
            .ok_or_else(|| "Clipboard item not found".to_string())?
    };

    win_listener::write_clipboard_unicode_text(&text)?;

    if hide_main.unwrap_or(false) {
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
    if delete_item(&mut store.items, &id) {
        persist_store(&store);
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
    if clear_unpinned_items(&mut store.items) {
        persist_store(&store);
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
        clear_unpinned_items, toggle_pin_item, upsert_clipboard_item, ClipboardItem,
        MAX_ITEM_CHARS, MAX_UNPINNED_ITEMS,
    };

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

        assert!(clear_unpinned_items(&mut items));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].text, "pinned");
        assert!(!clear_unpinned_items(&mut items));
    }
}
