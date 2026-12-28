//! Always-on-top sticky note windows ("pinned notes") with cascade placement,
//! collapse-to-header, and live bidirectional sync orchestrated through `main`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use tauri::{Emitter, LogicalSize, Manager, Size, WebviewUrl, WebviewWindowBuilder};

const PINNED_NOTE_PREFIX: &str = "pinned-note-";
const DEFAULT_WIDTH: f64 = 340.0;
const DEFAULT_HEIGHT: f64 = 380.0;
const MIN_WIDTH: f64 = 240.0;
const COLLAPSED_HEIGHT: f64 = 44.0;
const MIN_EXPANDED_HEIGHT: f64 = 160.0;
const MAX_EXPANDED_HEIGHT: f64 = 1400.0;
const CASCADE_STEP_PX: i32 = 28;
const CASCADE_WRAP: usize = 8;

pub struct PinnedNotesState {
    open_notes: Mutex<HashMap<String, String>>,
    collapse_state: Mutex<HashMap<String, (bool, f64)>>,
    cascade_counter: AtomicU32,
}

impl Default for PinnedNotesState {
    fn default() -> Self {
        Self {
            open_notes: Mutex::new(HashMap::new()),
            collapse_state: Mutex::new(HashMap::new()),
            cascade_counter: AtomicU32::new(0),
        }
    }
}

pub fn sanitize_pinned_note_label(note_id: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for &b in note_id.as_bytes() {
        hash ^= b as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }

    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in note_id.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 24 {
            break;
        }
    }
    let slug = slug.trim_matches(|c| c == '-' || c == '_');
    if slug.is_empty() {
        format!("{PINNED_NOTE_PREFIX}{hash:08x}")
    } else {
        format!("{PINNED_NOTE_PREFIX}{slug}-{hash:08x}")
    }
}

pub fn compute_cascade_position(
    index: usize,
    work_x: i32,
    work_y: i32,
    work_w: i32,
    work_h: i32,
    win_w: i32,
    win_h: i32,
) -> (i32, i32) {
    let margin = 16;
    let slot = (index % CASCADE_WRAP) as i32;
    let base_x = work_x + work_w - win_w - 64;
    let base_y = work_y + 72;

    let raw_x = base_x - slot * CASCADE_STEP_PX;
    let raw_y = base_y + slot * CASCADE_STEP_PX;

    let min_x = work_x + margin;
    let max_x = (work_x + work_w - win_w - margin).max(min_x);
    let min_y = work_y + margin;
    let max_y = (work_y + work_h - win_h - margin).max(min_y);

    (raw_x.clamp(min_x, max_x), raw_y.clamp(min_y, max_y))
}

fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let safe = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if safe {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(hex_upper(b >> 4));
            out.push(hex_upper(b & 0x0f));
        }
    }
    out
}

fn hex_upper(n: u8) -> char {
    match n {
        0..=9 => (b'0' + n) as char,
        _ => (b'A' + (n - 10)) as char,
    }
}

fn collect_live_note_ids(app: &tauri::AppHandle, state: &PinnedNotesState) -> Vec<String> {
    let mut live_ids = Vec::new();
    let mut stale_labels = Vec::new();
    if let Ok(mut guard) = state.open_notes.lock() {
        guard.retain(|note_id, label| {
            if app.get_webview_window(label).is_some() {
                live_ids.push(note_id.clone());
                true
            } else {
                stale_labels.push(label.clone());
                false
            }
        });
    }
    if !stale_labels.is_empty() {
        if let Ok(mut cguard) = state.collapse_state.lock() {
            for label in stale_labels {
                cguard.remove(&label);
            }
        }
    }
    live_ids.sort();
    live_ids
}

fn emit_pinned_list(app: &tauri::AppHandle, state: &PinnedNotesState) {
    let list = collect_live_note_ids(app, state);
    let _ = app.emit_to(
        "main",
        "slate:pinned-notes-changed",
        serde_json::json!({ "noteIds": list }),
    );
}

pub fn handle_window_destroyed(app: &tauri::AppHandle, label: &str) {
    if !label.starts_with(PINNED_NOTE_PREFIX) {
        return;
    }
    let Some(state) = app.try_state::<PinnedNotesState>() else {
        return;
    };
    let mut removed = false;
    if let Ok(mut guard) = state.open_notes.lock() {
        let before = guard.len();
        guard.retain(|_, v| v != label);
        removed = guard.len() != before;
    }
    if let Ok(mut cguard) = state.collapse_state.lock() {
        if cguard.remove(label).is_some() {
            removed = true;
        }
    }
    if removed {
        emit_pinned_list(app, &state);
    }
}

#[tauri::command]
pub async fn notes_pin_open(
    app: tauri::AppHandle,
    note_id: String,
    title: String,
) -> Result<(), String> {
    let clean_id = note_id.trim().to_string();
    if clean_id.is_empty() {
        return Err("empty_note_id".to_string());
    }

    // Must run off the Win32 main UI thread so WebView2 creation never deadlocks in Tauri v2.
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PinnedNotesState>();
        let label = sanitize_pinned_note_label(&clean_id);

        if let Some(existing) = app.get_webview_window(&label) {
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
            if let Ok(mut guard) = state.open_notes.lock() {
                guard.insert(clean_id, label);
            }
            emit_pinned_list(&app, &state);
            return Ok(());
        }

        let (work_x, work_y, work_w, work_h) = app
            .primary_monitor()
            .ok()
            .flatten()
            .map(|m| {
                let scale = m.scale_factor();
                let pos = m.position();
                let size = m.size();
                (
                    (pos.x as f64 / scale).round() as i32,
                    (pos.y as f64 / scale).round() as i32,
                    (size.width as f64 / scale).round() as i32,
                    (size.height as f64 / scale).round() as i32,
                )
            })
            .unwrap_or((0, 0, 1920, 1080));

        let slot_idx = state.cascade_counter.fetch_add(1, Ordering::Relaxed) as usize;
        let (pos_x, pos_y) = compute_cascade_position(
            slot_idx,
            work_x,
            work_y,
            work_w,
            work_h,
            DEFAULT_WIDTH as i32,
            DEFAULT_HEIGHT as i32,
        );

        let url = format!("pinned-note.html?id={}", encode_uri_component(&clean_id));
        let win_title = if title.trim().is_empty() {
            "Slate Note"
        } else {
            title.trim()
        };

        let win = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
            .title(win_title)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .resizable(true)
            .skip_taskbar(true)
            .maximizable(false)
            .minimizable(false)
            .inner_size(DEFAULT_WIDTH, DEFAULT_HEIGHT)
            .min_inner_size(MIN_WIDTH, COLLAPSED_HEIGHT)
            .position(pos_x as f64, pos_y as f64)
            .visible(false)
            .build()
            .map_err(|e| format!("failed_to_create_pinned_note: {e}"))?;

        if let Ok(mut guard) = state.open_notes.lock() {
            guard.insert(clean_id, label.clone());
        }
        if let Ok(mut cguard) = state.collapse_state.lock() {
            cguard.insert(label, (false, DEFAULT_HEIGHT));
        }

        let _ = win.show();
        let _ = win.set_focus();
        emit_pinned_list(&app, &state);
        Ok(())
    })
    .await
    .map_err(|e| format!("notes_pin_open_task_failed: {e}"))?
}

#[tauri::command]
pub async fn notes_pin_close(
    app: tauri::AppHandle,
    note_id: String,
) -> Result<(), String> {
    let clean_id = note_id.trim().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PinnedNotesState>();
        let label = {
            let mut guard = state
                .open_notes
                .lock()
                .map_err(|_| "pinned_notes_lock_poisoned".to_string())?;
            guard
                .remove(&clean_id)
                .unwrap_or_else(|| sanitize_pinned_note_label(&clean_id))
        };
        if let Ok(mut cguard) = state.collapse_state.lock() {
            cguard.remove(&label);
        }
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.close();
        }
        emit_pinned_list(&app, &state);
        Ok(())
    })
    .await
    .map_err(|e| format!("notes_pin_close_task_failed: {e}"))?
}

#[tauri::command]
pub fn notes_pin_list(
    app: tauri::AppHandle,
    state: tauri::State<'_, PinnedNotesState>,
) -> Vec<String> {
    collect_live_note_ids(&app, &state)
}

#[tauri::command]
pub async fn notes_pin_set_collapsed(
    app: tauri::AppHandle,
    label: String,
    collapsed: bool,
    expanded_height: f64,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PinnedNotesState>();
        let win = app
            .get_webview_window(&label)
            .ok_or_else(|| "pinned_note_not_found".to_string())?;

        let saved_pos = win.outer_position().ok();
        let scale = win.scale_factor().unwrap_or(1.0);
        let cur_inner = win.inner_size().map_err(|e| e.to_string())?;
        let cur_w = (cur_inner.width as f64 / scale).max(MIN_WIDTH);

        if collapsed {
            let stored_h = if expanded_height.is_finite() && expanded_height >= MIN_EXPANDED_HEIGHT {
                expanded_height.clamp(MIN_EXPANDED_HEIGHT, MAX_EXPANDED_HEIGHT)
            } else {
                state
                    .collapse_state
                    .lock()
                    .ok()
                    .and_then(|g| g.get(&label).map(|v| v.1))
                    .unwrap_or(DEFAULT_HEIGHT)
            };
            if let Ok(mut cguard) = state.collapse_state.lock() {
                cguard.insert(label, (true, stored_h));
            }
            let _ = win.set_min_size(Some(Size::Logical(LogicalSize::new(
                MIN_WIDTH,
                COLLAPSED_HEIGHT,
            ))));
            let _ = win.set_max_size(Some(Size::Logical(LogicalSize::new(
                4000.0,
                COLLAPSED_HEIGHT,
            ))));
            let _ = win.set_size(Size::Logical(LogicalSize::new(cur_w, COLLAPSED_HEIGHT)));
        } else {
            let stored_h = state
                .collapse_state
                .lock()
                .ok()
                .and_then(|g| g.get(&label).map(|v| v.1))
                .unwrap_or(DEFAULT_HEIGHT);
            let target_h = if expanded_height.is_finite() && expanded_height >= MIN_EXPANDED_HEIGHT {
                expanded_height.clamp(MIN_EXPANDED_HEIGHT, MAX_EXPANDED_HEIGHT)
            } else {
                stored_h.clamp(MIN_EXPANDED_HEIGHT, MAX_EXPANDED_HEIGHT)
            };
            if let Ok(mut cguard) = state.collapse_state.lock() {
                cguard.insert(label, (false, target_h));
            }
            let _ = win.set_max_size(None::<Size>);
            let _ = win.set_min_size(Some(Size::Logical(LogicalSize::new(
                MIN_WIDTH,
                COLLAPSED_HEIGHT,
            ))));
            let _ = win.set_size(Size::Logical(LogicalSize::new(cur_w, target_h)));
        }

        if let Some(pos) = saved_pos {
            if win.outer_position().ok() != Some(pos) {
                let _ = win.set_position(pos);
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("notes_pin_set_collapsed_task_failed: {e}"))?
}

#[tauri::command]
pub fn notes_pin_open_in_main(
    app: tauri::AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    crate::system_app::show_main_window(&app);
    app.emit_to("main", "slate:navigate-item", payload)
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn close_all_pinned_notes(app: &tauri::AppHandle) {
    let labels: Vec<String> = app
        .try_state::<PinnedNotesState>()
        .and_then(|st| st.open_notes.lock().ok().map(|g| g.values().cloned().collect()))
        .unwrap_or_default();
    for label in labels {
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn is_valid_tauri_label(label: &str) -> bool {
        !label.is_empty()
            && label.starts_with(PINNED_NOTE_PREFIX)
            && label
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    }

    #[test]
    fn sanitize_label_produces_valid_unique_labels_for_cyrillic_spaces_and_symbols() {
        let samples = [
            "w1::tab1",
            "w1::tab2",
            "Заметка 1",
            "Заметка 2",
            "note with spaces / colons : emoji 🎯",
            "!!!@@@###",
            "   ",
        ];
        let mut seen = std::collections::HashSet::new();
        for sample in samples {
            let label = sanitize_pinned_note_label(sample);
            assert!(is_valid_tauri_label(&label), "invalid label for {sample:?}: {label}");
            assert_eq!(label, sanitize_pinned_note_label(sample), "label must be deterministic");
            assert!(seen.insert(label.clone()), "collision for {sample:?}: {label}");
        }
    }

    #[test]
    fn cascade_position_offsets_and_clamps_within_work_area() {
        let (x0, y0) = compute_cascade_position(0, 0, 0, 1920, 1080, 340, 380);
        let (x1, y1) = compute_cascade_position(1, 0, 0, 1920, 1080, 340, 380);
        assert_ne!((x0, y0), (x1, y1));
        assert_eq!(x0 - x1, CASCADE_STEP_PX);
        assert_eq!(y1 - y0, CASCADE_STEP_PX);

        // Wrap after 8 slots returns to slot 0.
        assert_eq!(
            compute_cascade_position(0, 0, 0, 1920, 1080, 340, 380),
            compute_cascade_position(8, 0, 0, 1920, 1080, 340, 380)
        );

        // Small monitor stays strictly inside [16 .. work_w - win_w - 16].
        for idx in 0..10 {
            let (x, y) = compute_cascade_position(idx, 0, 0, 800, 600, 340, 380);
            assert!(x >= 16 && x <= 800 - 340 - 16, "x out of bounds: {x}");
            assert!(y >= 16 && y <= 600 - 380 - 16, "y out of bounds: {y}");
        }

        // Negative-origin left monitor stays strictly inside (-1920..0, 0..1080).
        for idx in 0..10 {
            let (x, y) = compute_cascade_position(idx, -1920, 0, 1920, 1080, 340, 380);
            assert!(x >= -1920 + 16 && x <= -340 - 16, "left-monitor x out of bounds: {x}");
            assert!(y >= 16 && y <= 1080 - 380 - 16, "left-monitor y out of bounds: {y}");
        }
    }
}
