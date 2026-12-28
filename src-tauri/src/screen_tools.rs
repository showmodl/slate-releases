//! Lightweight Screen Pin and Color Picker + Pixel Ruler utilities.
//! Zero background threads and zero idle CPU: captures run strictly on demand
//! via the shared DPI-aware GDI helper in `ocr.rs`.

use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder, WindowEvent};

pub const PIN_OVERLAY_LABEL: &str = "pin-overlay";
pub const PICKER_OVERLAY_LABEL: &str = "picker-overlay";

const MAX_ACTIVE_PINS: usize = 6;
const MIN_PIN_SELECTION_PX: i32 = 16;
const PIN_MIN_SCALE: f64 = 0.40;
const PIN_MAX_SCALE: f64 = 3.00;
const PIN_MIN_DIM_PX: u32 = 60;
const DIB_HEADER_BYTES: usize = 40;
const BMP_FILE_HEADER_BYTES: usize = 14;
const BRIDGE_TEMP_SUBDIR: &str = "slate-bridge";
const BRIDGE_MAX_AGE_SECS: u64 = 24 * 60 * 60;

static BRIDGE_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

static OVERLAY_OPENING: AtomicBool = AtomicBool::new(false);

struct OpeningGuard;
impl Drop for OpeningGuard {
    fn drop(&mut self) {
        OVERLAY_OPENING.store(false, Ordering::SeqCst);
    }
}

struct FrozenCapture {
    origin_x: i32,
    origin_y: i32,
    width: u32,
    height: u32,
    initial_mode: String,
    bgra: Vec<u8>,
    bmp: Vec<u8>,
}

struct PinRecord {
    orig_w: u32,
    orig_h: u32,
    current_scale: f64,
    dib: Vec<u8>,
    bmp: Vec<u8>,
}

pub struct ScreenToolsState {
    active_capture: Mutex<Option<FrozenCapture>>,
    pins: Mutex<HashMap<String, PinRecord>>,
    pin_order: Mutex<VecDeque<String>>,
    next_pin_id: AtomicU64,
}

impl Default for ScreenToolsState {
    fn default() -> Self {
        Self {
            active_capture: Mutex::new(None),
            pins: Mutex::new(HashMap::new()),
            pin_order: Mutex::new(VecDeque::new()),
            next_pin_id: AtomicU64::new(1),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayCaptureMeta {
    pub origin_x: i32,
    pub origin_y: i32,
    pub physical_width: u32,
    pub physical_height: u32,
    pub initial_mode: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinMeta {
    pub pin_id: String,
    pub orig_width: u32,
    pub orig_height: u32,
    pub scale: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinResizeResult {
    pub width: u32,
    pub height: u32,
    pub scale: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RulerMetrics {
    pub width: u32,
    pub height: u32,
    pub distance: u32,
    pub angle_deg: u16,
    pub copy_text: String,
}

#[allow(dead_code)]
pub fn rgb_to_hex(r: u8, g: u8, b: u8) -> String {
    format!("#{r:02X}{g:02X}{b:02X}")
}

#[allow(dead_code)]
pub fn rgb_to_hsl(r: u8, g: u8, b: u8) -> (u16, u8, u8) {
    let rf = r as f64 / 255.0;
    let gf = g as f64 / 255.0;
    let bf = b as f64 / 255.0;

    let max = rf.max(gf).max(bf);
    let min = rf.min(gf).min(bf);
    let delta = max - min;
    let l = (max + min) * 0.5;

    if delta <= f64::EPSILON {
        return (0, 0, (l * 100.0).round() as u8);
    }

    let s = if l > 0.5 {
        delta / (2.0 - max - min)
    } else {
        delta / (max + min)
    };

    let mut h = if (max - rf).abs() <= f64::EPSILON {
        ((gf - bf) / delta).rem_euclid(6.0)
    } else if (max - gf).abs() <= f64::EPSILON {
        (bf - rf) / delta + 2.0
    } else {
        (rf - gf) / delta + 4.0
    };
    h *= 60.0;

    let h_deg = h.round() as u16;
    let h_norm = if h_deg >= 360 { 0 } else { h_deg };
    (h_norm, (s * 100.0).round() as u8, (l * 100.0).round() as u8)
}

pub fn compute_pin_zoom_size(orig_w: u32, orig_h: u32, requested_scale: f64) -> (u32, u32) {
    if orig_w == 0 || orig_h == 0 {
        return (0, 0);
    }
    let scale = if requested_scale.is_finite() {
        requested_scale.clamp(PIN_MIN_SCALE, PIN_MAX_SCALE)
    } else {
        1.0
    };

    let mut w = (orig_w as f64 * scale).max(1.0);
    let mut h = (orig_h as f64 * scale).max(1.0);
    let min_side = w.min(h);
    if min_side < PIN_MIN_DIM_PX as f64 {
        let factor = PIN_MIN_DIM_PX as f64 / min_side;
        w *= factor;
        h *= factor;
    }

    (w.round().max(1.0) as u32, h.round().max(1.0) as u32)
}

#[allow(dead_code)]
pub fn compute_ruler_metrics(x1: i32, y1: i32, x2: i32, y2: i32) -> RulerMetrics {
    let width = x2.abs_diff(x1);
    let height = y2.abs_diff(y1);
    let distance = (width as f64).hypot(height as f64).round() as u32;
    let angle_deg = if width == 0 && height == 0 {
        0
    } else {
        (height as f64).atan2(width as f64).to_degrees().round() as u16
    };
    let copy_text = if width == 0 || height == 0 {
        format!("{distance} px")
    } else {
        format!("{width} × {height} px")
    };
    RulerMetrics {
        width,
        height,
        distance,
        angle_deg,
        copy_text,
    }
}

pub fn crop_bgra(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
) -> Result<Vec<u8>, String> {
    if w == 0 || h == 0 {
        return Err("invalid_crop_size".to_string());
    }
    if x.saturating_add(w) > src_w || y.saturating_add(h) > src_h {
        return Err("crop_out_of_bounds".to_string());
    }
    let src_stride = (src_w as usize)
        .checked_mul(4)
        .ok_or_else(|| "crop_overflow".to_string())?;
    let expected = src_stride
        .checked_mul(src_h as usize)
        .ok_or_else(|| "crop_overflow".to_string())?;
    if src.len() < expected {
        return Err("invalid_source_buffer".to_string());
    }
    let dst_stride = (w as usize)
        .checked_mul(4)
        .ok_or_else(|| "crop_overflow".to_string())?;
    let mut out = vec![0u8; dst_stride * (h as usize)];
    for row in 0..(h as usize) {
        let src_start = ((y as usize) + row) * src_stride + (x as usize) * 4;
        let dst_start = row * dst_stride;
        out[dst_start..dst_start + dst_stride].copy_from_slice(&src[src_start..src_start + dst_stride]);
    }
    Ok(out)
}

/// Converts top-down BGRA32 pixels into a standard bottom-up 32-bit BI_RGB DIB
/// accepted by both Windows `CF_DIB` clipboard and WebView2 BMP decoding.
pub fn bgra_top_down_to_bottom_up_dib(bgra: &[u8], w: u32, h: u32) -> Result<Vec<u8>, String> {
    if w == 0 || h == 0 {
        return Err("invalid_image_size".to_string());
    }
    let row_bytes = (w as usize)
        .checked_mul(4)
        .ok_or_else(|| "image_overflow".to_string())?;
    let pixel_bytes = row_bytes
        .checked_mul(h as usize)
        .ok_or_else(|| "image_overflow".to_string())?;
    if bgra.len() < pixel_bytes {
        return Err("invalid_pixel_buffer".to_string());
    }

    let mut dib = Vec::with_capacity(DIB_HEADER_BYTES + pixel_bytes);
    dib.extend_from_slice(&(DIB_HEADER_BYTES as u32).to_le_bytes()); // biSize
    dib.extend_from_slice(&(w as i32).to_le_bytes()); // biWidth
    dib.extend_from_slice(&(h as i32).to_le_bytes()); // biHeight > 0 (bottom-up)
    dib.extend_from_slice(&1u16.to_le_bytes()); // biPlanes
    dib.extend_from_slice(&32u16.to_le_bytes()); // biBitCount
    dib.extend_from_slice(&0u32.to_le_bytes()); // biCompression = BI_RGB
    dib.extend_from_slice(&(pixel_bytes as u32).to_le_bytes()); // biSizeImage
    dib.extend_from_slice(&0i32.to_le_bytes()); // biXPelsPerMeter
    dib.extend_from_slice(&0i32.to_le_bytes()); // biYPelsPerMeter
    dib.extend_from_slice(&0u32.to_le_bytes()); // biClrUsed
    dib.extend_from_slice(&0u32.to_le_bytes()); // biClrImportant

    for row in (0..(h as usize)).rev() {
        let start = row * row_bytes;
        dib.extend_from_slice(&bgra[start..start + row_bytes]);
    }
    Ok(dib)
}

pub fn dib_to_bmp(dib: &[u8]) -> Vec<u8> {
    let total_size = (BMP_FILE_HEADER_BYTES + dib.len()) as u32;
    let pixel_offset = (BMP_FILE_HEADER_BYTES + DIB_HEADER_BYTES) as u32;
    let mut bmp = Vec::with_capacity(total_size as usize);
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&total_size.to_le_bytes());
    bmp.extend_from_slice(&0u16.to_le_bytes());
    bmp.extend_from_slice(&0u16.to_le_bytes());
    bmp.extend_from_slice(&pixel_offset.to_le_bytes());
    bmp.extend_from_slice(dib);
    bmp
}

fn clear_active_capture(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<ScreenToolsState>() {
        if let Ok(mut slot) = state.active_capture.lock() {
            *slot = None;
        }
    }
}

fn destroy_window_if_present(app: &tauri::AppHandle, label: &str) {
    if let Some(win) = app.get_webview_window(label) {
        let _ = win.destroy();
    }
}

fn remove_pin_record(app: &tauri::AppHandle, pin_id: &str) {
    if let Some(state) = app.try_state::<ScreenToolsState>() {
        if let Ok(mut pins) = state.pins.lock() {
            pins.remove(pin_id);
        }
        if let Ok(mut order) = state.pin_order.lock() {
            order.retain(|id| id != pin_id);
        }
    }
}

fn is_valid_overlay_label(label: &str) -> bool {
    label == PIN_OVERLAY_LABEL || label == PICKER_OVERLAY_LABEL
}

fn open_frozen_overlay(
    app: &tauri::AppHandle,
    label: &'static str,
    url: &'static str,
    title: &'static str,
    initial_mode: &str,
) -> Result<(), String> {
    if app.get_webview_window(label).is_some() {
        destroy_window_if_present(app, label);
        clear_active_capture(app);
        return Ok(());
    }

    if OVERLAY_OPENING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(());
    }
    let _guard = OpeningGuard;

    let other_label = if label == PIN_OVERLAY_LABEL {
        PICKER_OVERLAY_LABEL
    } else {
        PIN_OVERLAY_LABEL
    };
    destroy_window_if_present(app, other_label);

    let (origin_x, origin_y, width_i, height_i) = crate::ocr::get_cursor_monitor_physical_bounds()?;
    if width_i <= 0 || height_i <= 0 {
        return Err("invalid_monitor_bounds".to_string());
    }
    let width = width_i as u32;
    let height = height_i as u32;
    let bgra = crate::ocr::capture_screen_rect_bgra_1to1(origin_x, origin_y, width_i, height_i)?;
    let dib = bgra_top_down_to_bottom_up_dib(&bgra, width, height)?;
    let bmp = dib_to_bmp(&dib);
    drop(dib);

    if let Some(state) = app.try_state::<ScreenToolsState>() {
        if let Ok(mut slot) = state.active_capture.lock() {
            *slot = Some(FrozenCapture {
                origin_x,
                origin_y,
                width,
                height,
                initial_mode: initial_mode.to_string(),
                bgra,
                bmp,
            });
        }
    }

    let win = match WebviewWindowBuilder::new(app, label, WebviewUrl::App(url.into()))
        .title(title)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .visible(false)
        .build()
    {
        Ok(w) => w,
        Err(err) => {
            clear_active_capture(app);
            return Err(format!("Failed to create {label}: {err}"));
        }
    };

    let app_for_ev = app.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Destroyed = event {
            if app_for_ev.get_webview_window(PIN_OVERLAY_LABEL).is_none()
                && app_for_ev.get_webview_window(PICKER_OVERLAY_LABEL).is_none()
            {
                clear_active_capture(&app_for_ev);
            }
        }
    });

    let _ = win.set_position(PhysicalPosition::new(origin_x, origin_y));
    let _ = win.set_size(PhysicalSize::new(width, height));
    let _ = win.show();
    let _ = win.set_position(PhysicalPosition::new(origin_x, origin_y));
    let _ = win.set_size(PhysicalSize::new(width, height));
    let _ = win.set_focus();
    Ok(())
}

pub fn open_pin_overlay(app: &tauri::AppHandle) -> Result<(), String> {
    open_frozen_overlay(
        app,
        PIN_OVERLAY_LABEL,
        "pin-overlay.html",
        "Slate Screen Pin",
        "pin",
    )
}

pub fn open_picker_overlay(app: &tauri::AppHandle, initial_mode: &str) -> Result<(), String> {
    let mode = if initial_mode == "ruler" {
        "ruler"
    } else {
        "picker"
    };
    open_frozen_overlay(
        app,
        PICKER_OVERLAY_LABEL,
        "picker.html",
        "Slate Color Picker",
        mode,
    )
}

pub fn close_all_screen_tools(app: &tauri::AppHandle) {
    let labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|lbl| lbl.as_str() == PICKER_OVERLAY_LABEL || lbl.starts_with("pin-"))
        .cloned()
        .collect();
    for lbl in labels {
        destroy_window_if_present(app, &lbl);
    }
    if let Some(state) = app.try_state::<ScreenToolsState>() {
        if let Ok(mut slot) = state.active_capture.lock() {
            *slot = None;
        }
        if let Ok(mut pins) = state.pins.lock() {
            pins.clear();
        }
        if let Ok(mut order) = state.pin_order.lock() {
            order.clear();
        }
    }
}

#[tauri::command]
pub async fn start_screen_pin(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_pin_overlay(&app))
        .await
        .map_err(|e| format!("pin_task_failed: {e}"))?
}

#[tauri::command]
pub async fn start_color_picker(
    app: tauri::AppHandle,
    mode: Option<String>,
) -> Result<(), String> {
    let target = mode.unwrap_or_else(|| "picker".to_string());
    tauri::async_runtime::spawn_blocking(move || open_picker_overlay(&app, &target))
        .await
        .map_err(|e| format!("picker_task_failed: {e}"))?
}

#[tauri::command]
pub fn get_overlay_capture_meta(
    state: tauri::State<'_, ScreenToolsState>,
) -> Result<OverlayCaptureMeta, String> {
    let guard = state
        .active_capture
        .lock()
        .map_err(|_| "screen_tools_lock_poisoned".to_string())?;
    let cap = guard
        .as_ref()
        .ok_or_else(|| "no_active_capture".to_string())?;
    Ok(OverlayCaptureMeta {
        origin_x: cap.origin_x,
        origin_y: cap.origin_y,
        physical_width: cap.width,
        physical_height: cap.height,
        initial_mode: cap.initial_mode.clone(),
    })
}

#[tauri::command]
pub fn get_overlay_capture_bmp(
    state: tauri::State<'_, ScreenToolsState>,
) -> Result<tauri::ipc::Response, String> {
    let guard = state
        .active_capture
        .lock()
        .map_err(|_| "screen_tools_lock_poisoned".to_string())?;
    let cap = guard
        .as_ref()
        .ok_or_else(|| "no_active_capture".to_string())?;
    Ok(tauri::ipc::Response::new(cap.bmp.clone()))
}

#[tauri::command]
pub fn cancel_screen_overlay(
    app: tauri::AppHandle,
    state: tauri::State<'_, ScreenToolsState>,
    label: String,
) {
    if !is_valid_overlay_label(&label) {
        return;
    }
    if let Ok(mut slot) = state.active_capture.lock() {
        *slot = None;
    }
    destroy_window_if_present(&app, &label);
}

#[tauri::command]
pub async fn create_screen_pin(
    app: tauri::AppHandle,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<String, String> {
    if width < MIN_PIN_SELECTION_PX || height < MIN_PIN_SELECTION_PX {
        return Err("selection_too_small".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<ScreenToolsState>();
        let cap = state
            .active_capture
            .lock()
            .map_err(|_| "screen_tools_lock_poisoned".to_string())?
            .take()
            .ok_or_else(|| "no_active_capture".to_string())?;

        destroy_window_if_present(&app, PIN_OVERLAY_LABEL);

        let rx = x.clamp(0, cap.width.saturating_sub(1) as i32) as u32;
        let ry = y.clamp(0, cap.height.saturating_sub(1) as i32) as u32;
        let rw = (width as u32).min(cap.width.saturating_sub(rx));
        let rh = (height as u32).min(cap.height.saturating_sub(ry));
        if (rw as i32) < MIN_PIN_SELECTION_PX || (rh as i32) < MIN_PIN_SELECTION_PX {
            return Err("selection_too_small".to_string());
        }

        let cropped = crop_bgra(&cap.bgra, cap.width, cap.height, rx, ry, rw, rh)?;
        let origin_x = cap.origin_x;
        let origin_y = cap.origin_y;
        drop(cap);

        let dib = bgra_top_down_to_bottom_up_dib(&cropped, rw, rh)?;
        let bmp = dib_to_bmp(&dib);
        drop(cropped);

        // Enforce at most MAX_ACTIVE_PINS concurrent pins by evicting the oldest.
        let mut evicted: Vec<String> = Vec::new();
        let pin_id = {
            let next_num = state.next_pin_id.fetch_add(1, Ordering::Relaxed);
            let id = format!("pin-{next_num}");
            let mut order = state
                .pin_order
                .lock()
                .map_err(|_| "screen_tools_lock_poisoned".to_string())?;
            let mut pins = state
                .pins
                .lock()
                .map_err(|_| "screen_tools_lock_poisoned".to_string())?;
            while order.len() >= MAX_ACTIVE_PINS {
                if let Some(old_id) = order.pop_front() {
                    pins.remove(&old_id);
                    evicted.push(old_id);
                }
            }
            pins.insert(
                id.clone(),
                PinRecord {
                    orig_w: rw,
                    orig_h: rh,
                    current_scale: 1.0,
                    dib,
                    bmp,
                },
            );
            order.push_back(id.clone());
            id
        };

        for old_id in evicted {
            destroy_window_if_present(&app, &old_id);
        }

        let url = format!("pin.html?id={pin_id}");
        let win = match WebviewWindowBuilder::new(&app, &pin_id, WebviewUrl::App(url.into()))
            .title("Slate Pin")
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .visible(false)
            .build()
        {
            Ok(w) => w,
            Err(err) => {
                remove_pin_record(&app, &pin_id);
                return Err(format!("Failed to create pin window: {err}"));
            }
        };

        let app_for_ev = app.clone();
        let id_for_ev = pin_id.clone();
        win.on_window_event(move |event| {
            if let WindowEvent::Destroyed = event {
                remove_pin_record(&app_for_ev, &id_for_ev);
            }
        });

        let pos_x = origin_x + rx as i32;
        let pos_y = origin_y + ry as i32;
        let _ = win.set_position(PhysicalPosition::new(pos_x, pos_y));
        let _ = win.set_size(PhysicalSize::new(rw, rh));
        let _ = win.show();
        let _ = win.set_position(PhysicalPosition::new(pos_x, pos_y));
        let _ = win.set_size(PhysicalSize::new(rw, rh));
        let _ = win.set_focus();
        Ok(pin_id)
    })
    .await
    .map_err(|e| format!("create_pin_task_failed: {e}"))?
}

#[tauri::command]
pub fn get_pin_meta(
    state: tauri::State<'_, ScreenToolsState>,
    pin_id: String,
) -> Result<PinMeta, String> {
    let pins = state
        .pins
        .lock()
        .map_err(|_| "screen_tools_lock_poisoned".to_string())?;
    let rec = pins.get(&pin_id).ok_or_else(|| "pin_not_found".to_string())?;
    Ok(PinMeta {
        pin_id,
        orig_width: rec.orig_w,
        orig_height: rec.orig_h,
        scale: rec.current_scale,
    })
}

#[tauri::command]
pub fn get_pin_image_bmp(
    state: tauri::State<'_, ScreenToolsState>,
    pin_id: String,
) -> Result<tauri::ipc::Response, String> {
    let pins = state
        .pins
        .lock()
        .map_err(|_| "screen_tools_lock_poisoned".to_string())?;
    let rec = pins.get(&pin_id).ok_or_else(|| "pin_not_found".to_string())?;
    Ok(tauri::ipc::Response::new(rec.bmp.clone()))
}

#[tauri::command]
pub fn resize_pin_window(
    app: tauri::AppHandle,
    state: tauri::State<'_, ScreenToolsState>,
    pin_id: String,
    scale: f64,
) -> Result<PinResizeResult, String> {
    let (new_w, new_h, eff_scale) = {
        let mut pins = state
            .pins
            .lock()
            .map_err(|_| "screen_tools_lock_poisoned".to_string())?;
        let rec = pins.get_mut(&pin_id).ok_or_else(|| "pin_not_found".to_string())?;
        let (nw, nh) = compute_pin_zoom_size(rec.orig_w, rec.orig_h, scale);
        let actual_scale = if rec.orig_w > 0 {
            nw as f64 / rec.orig_w as f64
        } else {
            1.0
        };
        rec.current_scale = actual_scale;
        (nw, nh, actual_scale)
    };

    if let Some(win) = app.get_webview_window(&pin_id) {
        let prev_pos = win.outer_position().ok();
        let prev_size = win.outer_size().ok();
        let _ = win.set_size(PhysicalSize::new(new_w, new_h));
        if let (Some(pos), Some(sz)) = (prev_pos, prev_size) {
            let cx = pos.x + (sz.width as i32) / 2;
            let cy = pos.y + (sz.height as i32) / 2;
            let nx = cx - (new_w as i32) / 2;
            let ny = cy - (new_h as i32) / 2;
            let _ = win.set_position(PhysicalPosition::new(nx, ny));
        }
    }

    Ok(PinResizeResult {
        width: new_w,
        height: new_h,
        scale: eff_scale,
    })
}

#[tauri::command]
pub fn copy_pin_to_clipboard(
    app: tauri::AppHandle,
    state: tauri::State<'_, ScreenToolsState>,
    pin_id: String,
) -> Result<(), String> {
    let dib = {
        let pins = state
            .pins
            .lock()
            .map_err(|_| "screen_tools_lock_poisoned".to_string())?;
        pins.get(&pin_id)
            .ok_or_else(|| "pin_not_found".to_string())?
            .dib
            .clone()
    };
    crate::clipboard::write_dib_to_clipboard(&dib)?;
    crate::island::push_screen_tool_toast(
        &app,
        "screen_pin_copied",
        String::new(),
        String::new(),
        None,
    );
    Ok(())
}

#[tauri::command]
pub fn close_pin_window(app: tauri::AppHandle, pin_id: String) {
    if !pin_id.starts_with("pin-") || pin_id == PIN_OVERLAY_LABEL {
        return;
    }
    remove_pin_record(&app, &pin_id);
    destroy_window_if_present(&app, &pin_id);
}

#[tauri::command]
pub fn complete_picker_copy(
    app: tauri::AppHandle,
    state: tauri::State<'_, ScreenToolsState>,
    clipboard_state: tauri::State<'_, crate::clipboard::ClipboardState>,
    text: String,
    color_hex: Option<String>,
    mode: String,
) -> Result<(), String> {
    if let Ok(mut slot) = state.active_capture.lock() {
        *slot = None;
    }
    destroy_window_if_present(&app, PICKER_OVERLAY_LABEL);

    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    crate::clipboard::store_and_write_text_to_clipboard(&app, &clipboard_state, trimmed)?;
    let kind = if mode == "ruler" {
        "picker_ruler_copied"
    } else {
        "picker_color_copied"
    };
    crate::island::push_screen_tool_toast(
        &app,
        kind,
        String::new(),
        trimmed.to_string(),
        color_hex,
    );
    Ok(())
}

fn cleanup_stale_bridge_files(dir: &std::path::Path, max_age: std::time::Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let age = now.duration_since(modified).unwrap_or_default();
        if age > max_age {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn save_bmp_as_bridge_png(
    bmp_bytes: &[u8],
    dir: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("bridge_dir_failed: {e}"))?;
    cleanup_stale_bridge_files(dir, std::time::Duration::from_secs(BRIDGE_MAX_AGE_SECS));

    let img = image::load_from_memory_with_format(bmp_bytes, image::ImageFormat::Bmp)
        .map_err(|e| format!("bridge_bmp_decode_failed: {e}"))?;
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = BRIDGE_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let path = dir.join(format!("pin-{millis}-{seq}.png"));
    img.save_with_format(&path, image::ImageFormat::Png)
        .map_err(|e| format!("bridge_png_save_failed: {e}"))?;
    Ok(path)
}

#[tauri::command]
pub async fn send_pin_to_module(
    app: tauri::AppHandle,
    state: tauri::State<'_, ScreenToolsState>,
    pin_id: String,
    target: String,
) -> Result<String, String> {
    if target != "image-converter" && target != "drop-studio" {
        return Err("invalid_bridge_target".to_string());
    }
    let bmp_bytes = {
        let pins = state
            .pins
            .lock()
            .map_err(|_| "screen_tools_lock_poisoned".to_string())?;
        pins.get(&pin_id)
            .map(|rec| rec.bmp.clone())
            .ok_or_else(|| "pin_not_found".to_string())?
    };

    let dir = std::env::temp_dir().join(BRIDGE_TEMP_SUBDIR);
    let saved_path = tauri::async_runtime::spawn_blocking(move || save_bmp_as_bridge_png(&bmp_bytes, &dir))
        .await
        .map_err(|e| format!("bridge_save_task_failed: {e}"))??;
    let png_path_str = saved_path.to_string_lossy().to_string();

    crate::system_app::show_main_window(&app);
    app.emit_to(
        "main",
        "slate:module-bridge",
        serde_json::json!({
            "target": target,
            "action": "openWithFiles",
            "paths": [png_path_str],
            "source": "screen-pin"
        }),
    )
    .map_err(|e| e.to_string())?;

    Ok(png_path_str)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rgb_to_hex_and_hsl() {
        assert_eq!(rgb_to_hex(255, 0, 0), "#FF0000");
        assert_eq!(rgb_to_hsl(255, 0, 0), (0, 100, 50));

        assert_eq!(rgb_to_hex(128, 128, 128), "#808080");
        assert_eq!(rgb_to_hsl(128, 128, 128), (0, 0, 50));

        assert_eq!(rgb_to_hex(59, 130, 246), "#3B82F6");
        let (h, s, l) = rgb_to_hsl(59, 130, 246);
        assert_eq!(h, 217);
        assert_eq!(s, 91);
        assert_eq!(l, 60);
    }

    #[test]
    fn test_compute_pin_zoom_size_aspect_and_clamps() {
        // Normal scale preserves exact aspect ratio.
        assert_eq!(compute_pin_zoom_size(400, 200, 1.5), (600, 300));
        // Clamps above 300%.
        assert_eq!(compute_pin_zoom_size(200, 100, 5.0), (600, 300));
        // Clamps below 40%.
        assert_eq!(compute_pin_zoom_size(500, 250, 0.1), (200, 100));
        // Enforces minimum 60px side while keeping 2:1 ratio intact.
        assert_eq!(compute_pin_zoom_size(100, 50, 0.4), (120, 60));
    }

    #[test]
    fn test_compute_ruler_metrics() {
        let horiz = compute_ruler_metrics(10, 20, 250, 20);
        assert_eq!(horiz.width, 240);
        assert_eq!(horiz.height, 0);
        assert_eq!(horiz.distance, 240);
        assert_eq!(horiz.angle_deg, 0);
        assert_eq!(horiz.copy_text, "240 px");

        let vert = compute_ruler_metrics(50, 110, 50, 10);
        assert_eq!(vert.width, 0);
        assert_eq!(vert.height, 100);
        assert_eq!(vert.distance, 100);
        assert_eq!(vert.angle_deg, 90);
        assert_eq!(vert.copy_text, "100 px");

        let diag = compute_ruler_metrics(0, 0, 3, 4);
        assert_eq!(diag.width, 3);
        assert_eq!(diag.height, 4);
        assert_eq!(diag.distance, 5);
        assert_eq!(diag.copy_text, "3 × 4 px");
    }

    #[test]
    fn test_crop_and_bmp_header() {
        let mut src = Vec::with_capacity(4 * 4 * 4);
        for y in 0u8..4 {
            for x in 0u8..4 {
                src.extend_from_slice(&[x, y, x + y, 0xFF]);
            }
        }
        let cropped = crop_bgra(&src, 4, 4, 1, 2, 2, 2).expect("crop succeeds");
        assert_eq!(cropped.len(), 2 * 2 * 4);
        // Top-left of crop is (1, 2)
        assert_eq!(&cropped[0..4], &[1, 2, 3, 0xFF]);

        let dib = bgra_top_down_to_bottom_up_dib(&cropped, 2, 2).expect("dib succeeds");
        assert_eq!(dib.len(), DIB_HEADER_BYTES + 16);
        // Bottom row in bottom-up DIB is original row y=3, starting at x=1 -> (1, 3, 4, 255)
        assert_eq!(&dib[DIB_HEADER_BYTES..DIB_HEADER_BYTES + 4], &[1, 3, 4, 0xFF]);

        let bmp = dib_to_bmp(&dib);
        assert_eq!(&bmp[0..2], b"BM");
        assert_eq!(u32::from_le_bytes([bmp[2], bmp[3], bmp[4], bmp[5]]), bmp.len() as u32);
    }

    #[test]
    fn bridge_png_roundtrip_writes_valid_png() {
        let dir = std::env::temp_dir().join(format!(
            "slate-bridge-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let mut rgba = image::RgbaImage::new(2, 2);
        rgba.put_pixel(0, 0, image::Rgba([255, 0, 0, 255]));
        rgba.put_pixel(1, 1, image::Rgba([0, 255, 0, 255]));
        let mut bmp_bytes = Vec::new();
        rgba.write_to(
            &mut std::io::Cursor::new(&mut bmp_bytes),
            image::ImageFormat::Bmp,
        )
        .expect("encode bmp");

        let out = save_bmp_as_bridge_png(&bmp_bytes, &dir).expect("save bridge png");
        assert!(out.exists());
        assert_eq!(out.extension().and_then(|e| e.to_str()), Some("png"));
        let decoded = image::open(&out).expect("decode saved png");
        assert_eq!(decoded.width(), 2);
        assert_eq!(decoded.height(), 2);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_stale_bridge_files_respects_age() {
        let dir = std::env::temp_dir().join(format!(
            "slate-bridge-clean-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("create test dir");
        let file = dir.join("pin-old.png");
        std::fs::write(&file, b"dummy").expect("write test file");

        cleanup_stale_bridge_files(&dir, std::time::Duration::from_secs(BRIDGE_MAX_AGE_SECS));
        assert!(file.exists());

        cleanup_stale_bridge_files(&dir, std::time::Duration::ZERO);
        assert!(!file.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
