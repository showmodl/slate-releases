//! Surface Engine: 4 visual shells, safe DWM dark-mode sync (no frame extension or
//! transparent backdrop hacks), and strictly off-UI-thread Material You color extraction.

use serde::Serialize;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Mutex;
use tauri::{Emitter, Manager};

/// Tracks last applied corner state for `"main"`: 0 = unknown, 1 = square (expanded), 2 = rounded.
static LAST_MAIN_CORNER_STATE: AtomicU8 = AtomicU8::new(0);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PhysicalRectI32 {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

fn rect_from_pos_size(x: i32, y: i32, w: u32, h: u32) -> PhysicalRectI32 {
    PhysicalRectI32 {
        left: x,
        top: y,
        right: x.saturating_add(w as i32),
        bottom: y.saturating_add(h as i32),
    }
}

fn rect_matches_area(win: PhysicalRectI32, area: PhysicalRectI32, tolerance: i32) -> bool {
    (win.left - area.left).abs() <= tolerance
        && (win.top - area.top).abs() <= tolerance
        && (win.right - area.right).abs() <= tolerance
        && (win.bottom - area.bottom).abs() <= tolerance
}

fn is_rect_expanded_for_monitor(
    win: PhysicalRectI32,
    monitor_full: PhysicalRectI32,
    monitor_work: PhysicalRectI32,
) -> bool {
    const TOLERANCE_PX: i32 = 2;
    rect_matches_area(win, monitor_full, TOLERANCE_PX)
        || rect_matches_area(win, monitor_work, TOLERANCE_PX)
}

use crate::settings::{save_settings_atomic, AppSettings, SettingsState};

pub const SHELL_SLATE_NOIR: &str = "slate-noir";
pub const SHELL_MATERIAL_YOU: &str = "material-you";
pub const SHELL_NATIVE_FLUENT: &str = "native-fluent";
pub const SHELL_SOFT_PAPER: &str = "soft-paper";
pub const DEFAULT_FALLBACK_SEED: &str = "#6C8CFF";

const MAX_WALLPAPER_BYTES: u64 = 40 * 1024 * 1024;
const WALLPAPER_EXTRACT_TIMEOUT_MS: u64 = 1500;
const HUE_BIN_COUNT: usize = 24;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialYouTokens {
    pub bg: String,
    pub bg_rgb: String,
    pub surface: String,
    pub surface_elevated: String,
    pub surface_hover: String,
    pub accent: String,
    pub accent_rgb: String,
    pub accent_strong: String,
    pub accent_soft: String,
    pub text: String,
    pub text_muted: String,
    pub border: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceStatePayload {
    pub shell: String,
    pub global_shell: String,
    pub material_you_seed: Option<String>,
    pub resolved_seed_hex: String,
    pub seed_source: String,
    pub tokens: MaterialYouTokens,
}

struct SurfaceCache {
    active_runtime_shell: Option<String>,
    resolved_seed_hex: String,
    seed_source: String,
    extracted_once: bool,
}

impl Default for SurfaceCache {
    fn default() -> Self {
        Self {
            active_runtime_shell: None,
            resolved_seed_hex: DEFAULT_FALLBACK_SEED.to_string(),
            seed_source: "default".to_string(),
            extracted_once: false,
        }
    }
}

fn resolve_cached_runtime_shell(active_runtime_shell: Option<&str>, global_shell: &str) -> String {
    normalize_surface_shell(active_runtime_shell.unwrap_or(global_shell)).to_string()
}

pub struct SurfaceState(Mutex<SurfaceCache>);

impl Default for SurfaceState {
    fn default() -> Self {
        Self(Mutex::new(SurfaceCache::default()))
    }
}

/// Normalizes persisted/requested shell names. Legacy `"liquid-glass"` and unknown values
/// safely fall back to `"slate-noir"`.
pub fn normalize_surface_shell(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        SHELL_MATERIAL_YOU => SHELL_MATERIAL_YOU,
        SHELL_NATIVE_FLUENT => SHELL_NATIVE_FLUENT,
        SHELL_SOFT_PAPER => SHELL_SOFT_PAPER,
        _ => SHELL_SLATE_NOIR,
    }
}

#[allow(dead_code)]
pub fn resolve_effective_shell(global_shell: &str, space_override: Option<&str>) -> &'static str {
    if let Some(raw) = space_override {
        match raw.trim().to_ascii_lowercase().as_str() {
            SHELL_SLATE_NOIR => return SHELL_SLATE_NOIR,
            SHELL_MATERIAL_YOU => return SHELL_MATERIAL_YOU,
            SHELL_NATIVE_FLUENT => return SHELL_NATIVE_FLUENT,
            SHELL_SOFT_PAPER => return SHELL_SOFT_PAPER,
            _ => {}
        }
    }
    normalize_surface_shell(global_shell)
}

pub fn normalize_hex_color(raw: &str) -> Option<String> {
    let trimmed = raw.trim().strip_prefix('#').unwrap_or(raw.trim());
    if trimmed.len() != 6 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!("#{}", trimmed.to_ascii_uppercase()))
}

pub fn immersive_dark_for_shell(shell: &str) -> bool {
    normalize_surface_shell(shell) != SHELL_SOFT_PAPER
}

pub fn parse_win32_accent_dword(dword: u32) -> String {
    let r = (dword & 0xFF) as u8;
    let g = ((dword >> 8) & 0xFF) as u8;
    let b = ((dword >> 16) & 0xFF) as u8;
    format!("#{r:02X}{g:02X}{b:02X}")
}

fn parse_hex_rgb(hex: &str) -> (u8, u8, u8) {
    let clean = hex.trim().strip_prefix('#').unwrap_or(hex.trim());
    if clean.len() != 6 {
        return (0x6C, 0x8C, 0xFF);
    }
    let r = u8::from_str_radix(&clean[0..2], 16).unwrap_or(0x6C);
    let g = u8::from_str_radix(&clean[2..4], 16).unwrap_or(0x8C);
    let b = u8::from_str_radix(&clean[4..6], 16).unwrap_or(0xFF);
    (r, g, b)
}

fn rgb_to_hsl_f(r: u8, g: u8, b: u8) -> (f64, f64, f64) {
    let rf = r as f64 / 255.0;
    let gf = g as f64 / 255.0;
    let bf = b as f64 / 255.0;
    let max = rf.max(gf).max(bf);
    let min = rf.min(gf).min(bf);
    let delta = max - min;
    let l = (max + min) * 0.5;
    if delta <= f64::EPSILON {
        return (0.0, 0.0, l);
    }
    let s = if l > 0.5 {
        delta / (2.0 - max - min)
    } else {
        delta / (max + min)
    };
    let h = if (max - rf).abs() <= f64::EPSILON {
        ((gf - bf) / delta).rem_euclid(6.0)
    } else if (max - gf).abs() <= f64::EPSILON {
        (bf - rf) / delta + 2.0
    } else {
        (rf - gf) / delta + 4.0
    } * 60.0;
    (h, s, l)
}

fn hsl_to_rgb(h_deg: f64, s: f64, l: f64) -> (u8, u8, u8) {
    let h = h_deg.rem_euclid(360.0) / 360.0;
    let s = s.clamp(0.0, 1.0);
    let l = l.clamp(0.0, 1.0);
    if s <= f64::EPSILON {
        let v = (l * 255.0).round() as u8;
        return (v, v, v);
    }
    let q = if l < 0.5 { l * (1.0 + s) } else { l + s - l * s };
    let p = 2.0 * l - q;
    let hue2rgb = |t_in: f64| -> f64 {
        let mut t = t_in;
        if t < 0.0 {
            t += 1.0;
        }
        if t > 1.0 {
            t -= 1.0;
        }
        if t < 1.0 / 6.0 {
            p + (q - p) * 6.0 * t
        } else if t < 0.5 {
            q
        } else if t < 2.0 / 3.0 {
            p + (q - p) * (2.0 / 3.0 - t) * 6.0
        } else {
            p
        }
    };
    (
        (hue2rgb(h + 1.0 / 3.0) * 255.0).round().clamp(0.0, 255.0) as u8,
        (hue2rgb(h) * 255.0).round().clamp(0.0, 255.0) as u8,
        (hue2rgb(h - 1.0 / 3.0) * 255.0).round().clamp(0.0, 255.0) as u8,
    )
}

fn rgb_hex(c: (u8, u8, u8)) -> String {
    format!("#{:02X}{:02X}{:02X}", c.0, c.1, c.2)
}

pub fn pick_dominant_hue_color(rgba: &[u8]) -> Option<String> {
    #[derive(Clone, Copy, Default)]
    struct Bin {
        score: f64,
        r_sum: f64,
        g_sum: f64,
        b_sum: f64,
    }
    let mut bins = [Bin::default(); HUE_BIN_COUNT];

    for px in rgba.chunks_exact(4) {
        if px[3] < 128 {
            continue;
        }
        let (h, s, l) = rgb_to_hsl_f(px[0], px[1], px[2]);
        if l < 0.14 || l > 0.88 || s < 0.16 {
            continue;
        }
        let bin_idx = ((h / 360.0) * HUE_BIN_COUNT as f64).floor() as usize % HUE_BIN_COUNT;
        let weight = s * (1.0 - (l - 0.5).abs() * 1.4).max(0.2);
        let b = &mut bins[bin_idx];
        b.score += weight;
        b.r_sum += px[0] as f64 * weight;
        b.g_sum += px[1] as f64 * weight;
        b.b_sum += px[2] as f64 * weight;
    }

    let best = bins
        .iter()
        .max_by(|a, b| a.score.total_cmp(&b.score))
        .filter(|b| b.score > 0.0)?;
    let r = (best.r_sum / best.score).round().clamp(0.0, 255.0) as u8;
    let g = (best.g_sum / best.score).round().clamp(0.0, 255.0) as u8;
    let b = (best.b_sum / best.score).round().clamp(0.0, 255.0) as u8;
    Some(rgb_hex((r, g, b)))
}

pub fn build_material_you_tokens(seed_hex: &str) -> (MaterialYouTokens, (u8, u8, u8)) {
    let normalized =
        normalize_hex_color(seed_hex).unwrap_or_else(|| DEFAULT_FALLBACK_SEED.to_string());
    let (sr, sg, sb) = parse_hex_rgb(&normalized);
    let (h, _s, _l) = rgb_to_hsl_f(sr, sg, sb);

    let bg_rgb = hsl_to_rgb(h, 0.16, 0.08);
    let surface_rgb = hsl_to_rgb(h, 0.15, 0.14);
    let elevated_rgb = hsl_to_rgb(h, 0.16, 0.18);
    let hover_rgb = hsl_to_rgb(h, 0.17, 0.23);
    let accent_rgb = hsl_to_rgb(h, 0.74, 0.76);
    let accent_strong_rgb = hsl_to_rgb(h, 0.68, 0.64);
    let text_rgb = hsl_to_rgb(h, 0.14, 0.93);
    let muted_rgb = hsl_to_rgb(h, 0.11, 0.69);

    let tokens = MaterialYouTokens {
        bg: rgb_hex(bg_rgb),
        bg_rgb: format!("{}, {}, {}", bg_rgb.0, bg_rgb.1, bg_rgb.2),
        surface: rgb_hex(surface_rgb),
        surface_elevated: rgb_hex(elevated_rgb),
        surface_hover: rgb_hex(hover_rgb),
        accent: rgb_hex(accent_rgb),
        accent_rgb: format!("{}, {}, {}", accent_rgb.0, accent_rgb.1, accent_rgb.2),
        accent_strong: rgb_hex(accent_strong_rgb),
        accent_soft: format!("rgba({}, {}, {}, 0.22)", accent_rgb.0, accent_rgb.1, accent_rgb.2),
        text: rgb_hex(text_rgb),
        text_muted: rgb_hex(muted_rgb),
        border: format!("rgba({}, {}, {}, 0.12)", text_rgb.0, text_rgb.1, text_rgb.2),
    };
    (tokens, bg_rgb)
}

fn solid_bg_for_shell(shell: &str, my_bg: (u8, u8, u8)) -> (u8, u8, u8) {
    match normalize_surface_shell(shell) {
        SHELL_SOFT_PAPER => (0xCF, 0xC8, 0xBA),
        SHELL_MATERIAL_YOU => my_bg,
        SHELL_NATIVE_FLUENT => (0x20, 0x20, 0x20),
        _ => (0x06, 0x06, 0x08),
    }
}

/// Returns the opaque RGB background color matching the active shell for `"main"`.
pub fn current_main_bg_rgb(app: &tauri::AppHandle) -> (u8, u8, u8) {
    let global_shell = app
        .try_state::<SettingsState>()
        .and_then(|s| {
            s.0.lock()
                .ok()
                .map(|g| normalize_surface_shell(&g.surface_shell).to_string())
        })
        .unwrap_or_else(|| SHELL_SLATE_NOIR.to_string());
    let (active_runtime, resolved_seed) = app
        .try_state::<SurfaceState>()
        .and_then(|s| {
            s.0.lock()
                .ok()
                .map(|c| (c.active_runtime_shell.clone(), c.resolved_seed_hex.clone()))
        })
        .unwrap_or_else(|| (None, DEFAULT_FALLBACK_SEED.to_string()));
    let effective_shell = resolve_cached_runtime_shell(active_runtime.as_deref(), &global_shell);
    let (_tokens, my_bg) = build_material_you_tokens(&resolved_seed);
    solid_bg_for_shell(&effective_shell, my_bg)
}

#[cfg(windows)]
mod win_surface {
    use super::{
        immersive_dark_for_shell, parse_win32_accent_dword, pick_dominant_hue_color,
        DEFAULT_FALLBACK_SEED, MAX_WALLPAPER_BYTES, WALLPAPER_EXTRACT_TIMEOUT_MS,
    };
    use std::ffi::c_void;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::mpsc;
    use std::time::Duration;
    use windows::core::w;
    use windows::Graphics::Imaging::{
        BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat, BitmapTransform, ColorManagementMode,
        ExifOrientationMode,
    };
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};
    use windows::Win32::Foundation::{RECT, S_FALSE, S_OK};
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWCP_DONOTROUND, DWMWCP_ROUND, DWMWINDOWATTRIBUTE,
        DWMWA_WINDOW_CORNER_PREFERENCE, DWM_WINDOW_CORNER_PREFERENCE,
    };
    use windows::Win32::Graphics::Gdi::{
        CreateRectRgn, DeleteObject, GetWindowRgnBox, SetWindowRgn, HGDIOBJ, HRGN, RGN_ERROR,
        SIMPLEREGION,
    };
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, SystemParametersInfoW, SPI_GETDESKWALLPAPER,
        SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
    };

    const DWMWA_USE_IMMERSIVE_DARK_MODE_ID: i32 = 20;

    struct ComGuard(bool);
    impl ComGuard {
        /// Initializes COM strictly as MTA on a dedicated worker thread.
        fn init_mta() -> Result<Self, ()> {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if hr == S_OK || hr == S_FALSE {
                Ok(Self(true))
            } else {
                Err(())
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

    /// Sets only `DWMWA_USE_IMMERSIVE_DARK_MODE` — never extends frame margins or enables
    /// system backdrops so Windows 11 never draws native caption buttons or corner voids.
    pub fn apply_window_dark_mode(win: &tauri::WebviewWindow, shell: &str) {
        let Ok(raw_hwnd) = win.hwnd() else {
            return;
        };
        let hwnd = windows::Win32::Foundation::HWND(raw_hwnd.0);
        let dark_val: i32 = if immersive_dark_for_shell(shell) { 1 } else { 0 };
        unsafe {
            if let Err(err) = DwmSetWindowAttribute(
                hwnd,
                DWMWINDOWATTRIBUTE(DWMWA_USE_IMMERSIVE_DARK_MODE_ID),
                &dark_val as *const i32 as *const c_void,
                std::mem::size_of::<i32>() as u32,
            ) {
                eprintln!("Slate surface: DWM dark mode skipped ({err})");
            }
        }
    }

    pub fn apply_window_corner_preference(win: &tauri::Window, square: bool) {
        let Ok(raw_hwnd) = win.hwnd() else {
            return;
        };
        let hwnd = windows::Win32::Foundation::HWND(raw_hwnd.0);
        let pref: DWM_WINDOW_CORNER_PREFERENCE = if square {
            DWMWCP_DONOTROUND
        } else {
            DWMWCP_ROUND
        };
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&pref as *const DWM_WINDOW_CORNER_PREFERENCE).cast::<c_void>(),
                std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
            );
            let mut rgn_box = RECT::default();
            if square {
                let mut rect = RECT::default();
                if GetWindowRect(hwnd, &mut rect).is_ok() {
                    let w = rect.right - rect.left;
                    let h = rect.bottom - rect.top;
                    if w > 0 && h > 0 {
                        let cur_type = GetWindowRgnBox(hwnd, &mut rgn_box);
                        let already_rect = cur_type == SIMPLEREGION
                            && rgn_box.left == 0
                            && rgn_box.top == 0
                            && rgn_box.right == w
                            && rgn_box.bottom == h;
                        if !already_rect {
                            let rgn = CreateRectRgn(0, 0, w, h);
                            if !rgn.is_invalid() && SetWindowRgn(hwnd, rgn, true) == 0 {
                                // Only delete when SetWindowRgn fails; otherwise Windows owns `rgn`.
                                let _ = DeleteObject(HGDIOBJ(rgn.0));
                            }
                        }
                    }
                }
            } else if GetWindowRgnBox(hwnd, &mut rgn_box) != RGN_ERROR {
                let _ = SetWindowRgn(hwnd, HRGN::default(), true);
            }
        }
    }

    pub fn get_window_outer_rect(win: &tauri::Window) -> Option<super::PhysicalRectI32> {
        let raw_hwnd = win.hwnd().ok()?;
        let hwnd = windows::Win32::Foundation::HWND(raw_hwnd.0);
        let mut rect = RECT::default();
        let ok = unsafe { GetWindowRect(hwnd, &mut rect).is_ok() };
        ok.then_some(super::PhysicalRectI32 {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
        })
    }

    fn read_wallpaper_path() -> Option<PathBuf> {
        let mut buf = [0u16; 520];
        let ok = unsafe {
            SystemParametersInfoW(
                SPI_GETDESKWALLPAPER,
                buf.len() as u32,
                Some(buf.as_mut_ptr() as *mut c_void),
                SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
            )
        }
        .is_ok();
        if !ok {
            return None;
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let path = String::from_utf16_lossy(&buf[..len]).trim().to_string();
        if path.is_empty() {
            None
        } else {
            Some(PathBuf::from(path))
        }
    }

    fn sample_wallpaper_color_mta(path: &Path) -> Option<String> {
        // Runs on an isolated MTA thread so WinRT `.get()` can never deadlock an STA UI thread.
        let _com = ComGuard::init_mta().ok()?;
        let bytes = fs::read(path).ok()?;

        let stream = InMemoryRandomAccessStream::new().ok()?;
        let out_stream = stream.GetOutputStreamAt(0).ok()?;
        let writer = DataWriter::CreateDataWriter(&out_stream).ok()?;
        writer.WriteBytes(&bytes).ok()?;
        writer.StoreAsync().ok()?.get().ok()?;
        writer.FlushAsync().ok()?.get().ok()?;
        let _ = writer.DetachStream();
        stream.Seek(0).ok()?;

        let decoder = BitmapDecoder::CreateAsync(&stream).ok()?.get().ok()?;
        let transform = BitmapTransform::new().ok()?;
        transform.SetScaledWidth(32).ok()?;
        transform.SetScaledHeight(32).ok()?;

        let pixel_provider = decoder
            .GetPixelDataTransformedAsync(
                BitmapPixelFormat::Rgba8,
                BitmapAlphaMode::Ignore,
                &transform,
                ExifOrientationMode::IgnoreExifOrientation,
                ColorManagementMode::DoNotColorManage,
            )
            .ok()?
            .get()
            .ok()?;
        let pixels = pixel_provider.DetachPixelData().ok()?;
        pick_dominant_hue_color(&pixels)
    }

    fn read_windows_accent_color() -> Option<String> {
        let mut value: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                w!("Software\\Microsoft\\Windows\\DWM"),
                w!("AccentColor"),
                RRF_RT_REG_DWORD,
                None,
                Some(&mut value as *mut u32 as *mut c_void),
                Some(&mut size),
            )
        };
        if status.is_ok() && value != 0 {
            Some(parse_win32_accent_dword(value))
        } else {
            None
        }
    }

    pub fn read_windows_accent_or_default() -> (String, &'static str) {
        if let Some(accent) = read_windows_accent_color() {
            return (accent, "accent");
        }
        (DEFAULT_FALLBACK_SEED.to_string(), "default")
    }

    pub fn extract_seed_from_path_with_timeout(
        override_path: Option<PathBuf>,
        timeout: Duration,
    ) -> (String, &'static str) {
        let path_opt = override_path.or_else(read_wallpaper_path);
        let Some(path) = path_opt else {
            return read_windows_accent_or_default();
        };
        let Ok(meta) = fs::metadata(&path) else {
            return read_windows_accent_or_default();
        };
        if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_WALLPAPER_BYTES {
            return read_windows_accent_or_default();
        }

        let (tx, rx) = mpsc::channel();
        let spawn_res = std::thread::Builder::new()
            .name("slate-wallpaper-seed".to_string())
            .spawn(move || {
                let hex = sample_wallpaper_color_mta(&path);
                let _ = tx.send(hex);
            });

        if spawn_res.is_ok() {
            match rx.recv_timeout(timeout) {
                Ok(Some(hex)) => return (hex, "wallpaper"),
                Ok(None) => {}
                Err(err) => {
                    eprintln!("Slate surface: wallpaper extraction fallback ({err})");
                }
            }
        }

        read_windows_accent_or_default()
    }

    pub fn extract_seed() -> (String, &'static str) {
        extract_seed_from_path_with_timeout(None, Duration::from_millis(WALLPAPER_EXTRACT_TIMEOUT_MS))
    }
}

#[cfg(not(windows))]
mod win_surface {
    use super::DEFAULT_FALLBACK_SEED;
    use std::path::PathBuf;
    use std::time::Duration;

    pub fn apply_window_dark_mode(_win: &tauri::WebviewWindow, _shell: &str) {}

    pub fn apply_window_corner_preference(_win: &tauri::Window, _square: bool) {}

    pub fn get_window_outer_rect(_win: &tauri::Window) -> Option<super::PhysicalRectI32> {
        None
    }

    pub fn read_windows_accent_or_default() -> (String, &'static str) {
        (DEFAULT_FALLBACK_SEED.to_string(), "default")
    }

    pub fn extract_seed_from_path_with_timeout(
        _override_path: Option<PathBuf>,
        _timeout: Duration,
    ) -> (String, &'static str) {
        read_windows_accent_or_default()
    }

    pub fn extract_seed() -> (String, &'static str) {
        read_windows_accent_or_default()
    }
}

fn build_payload(
    shell: &str,
    global_shell: &str,
    manual_seed: Option<String>,
    resolved_seed_hex: String,
    seed_source: String,
) -> (SurfaceStatePayload, (u8, u8, u8)) {
    let (tokens, my_bg) = build_material_you_tokens(&resolved_seed_hex);
    let payload = SurfaceStatePayload {
        shell: normalize_surface_shell(shell).to_string(),
        global_shell: normalize_surface_shell(global_shell).to_string(),
        material_you_seed: manual_seed,
        resolved_seed_hex,
        seed_source,
        tokens,
    };
    (payload, my_bg)
}

/// Applies only `DWMWA_USE_IMMERSIVE_DARK_MODE` and an opaque (`alpha = 255`) WebView2 background
/// color to `"main"` — never transparent alpha or extended frame margins.
fn apply_main_surface(
    app: &tauri::AppHandle,
    shell: &str,
    my_bg: (u8, u8, u8),
    already_on_main_thread: bool,
) {
    let Some(main_win) = app.get_webview_window("main") else {
        return;
    };
    win_surface::apply_window_dark_mode(&main_win, shell);
    let solid = solid_bg_for_shell(shell, my_bg);
    let bg_color = tauri::window::Color(solid.0, solid.1, solid.2, 255);
    crate::power_mem::apply_main_webview_bg_color(app, solid);

    if already_on_main_thread {
        let _ = main_win.set_background_color(Some(bg_color));
    } else {
        let app_bg = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(w) = app_bg.get_webview_window("main") {
                let _ = w.set_background_color(Some(bg_color));
            }
        });
    }
}

/// Fast non-blocking startup hook (<1 ms, zero WinRT calls on the UI thread).
pub fn apply_initial_surface(app: &tauri::AppHandle, settings: &AppSettings) {
    let shell = normalize_surface_shell(&settings.surface_shell).to_string();
    let manual_seed = settings
        .material_you_seed
        .as_deref()
        .and_then(normalize_hex_color);

    let (resolved_seed, source) = if let Some(ref manual) = manual_seed {
        (manual.clone(), "manual".to_string())
    } else if shell == SHELL_NATIVE_FLUENT {
        let (hex, src) = win_surface::read_windows_accent_or_default();
        (hex, src.to_string())
    } else {
        (DEFAULT_FALLBACK_SEED.to_string(), "default".to_string())
    };

    let (_tokens, my_bg) = build_material_you_tokens(&resolved_seed);
    apply_main_surface(app, &shell, my_bg, true);

    if let Some(surface_state) = app.try_state::<SurfaceState>() {
        if let Ok(mut cache) = surface_state.0.lock() {
            cache.active_runtime_shell = Some(shell.clone());
            cache.resolved_seed_hex = resolved_seed;
            cache.seed_source = source;
            cache.extracted_once = false;
        }
    }

    if shell == SHELL_MATERIAL_YOU && manual_seed.is_none() {
        let app_bg = app.clone();
        let _ = std::thread::Builder::new()
            .name("slate-surface-boot-seed".to_string())
            .spawn(move || {
                let (hex, src) = win_surface::extract_seed();

                let (global_shell, still_auto_my) = app_bg
                    .try_state::<SettingsState>()
                    .and_then(|s| {
                        s.0.lock().ok().map(|g| {
                            let gs = normalize_surface_shell(&g.surface_shell).to_string();
                            let auto_my = g.material_you_seed.is_none();
                            (gs, auto_my)
                        })
                    })
                    .unwrap_or_else(|| (SHELL_SLATE_NOIR.to_string(), false));

                let runtime_shell = app_bg
                    .try_state::<SurfaceState>()
                    .and_then(|s| {
                        s.0.lock()
                            .ok()
                            .map(|c| resolve_cached_runtime_shell(c.active_runtime_shell.as_deref(), &global_shell))
                    })
                    .unwrap_or_else(|| global_shell.clone());

                if runtime_shell != SHELL_MATERIAL_YOU || !still_auto_my {
                    return;
                }

                let (payload, next_bg) =
                    build_payload(SHELL_MATERIAL_YOU, &global_shell, None, hex.clone(), src.to_string());
                apply_main_surface(&app_bg, SHELL_MATERIAL_YOU, next_bg, false);

                if let Some(surface_state) = app_bg.try_state::<SurfaceState>() {
                    if let Ok(mut cache) = surface_state.0.lock() {
                        cache.resolved_seed_hex = hex;
                        cache.seed_source = src.to_string();
                        cache.extracted_once = true;
                    }
                }

                let _ = app_bg.emit("surface-changed", &payload);
            });
    }
}

/// Returns true if the `"main"` window is maximized, fullscreen, or fills its monitor/work area
/// within 2 physical pixels (borderless fullscreen mode).
pub fn is_main_window_expanded(window: &tauri::Window) -> bool {
    if window.is_maximized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
        return true;
    }
    let Some(win_rect) = window
        .outer_position()
        .ok()
        .zip(window.outer_size().ok())
        .map(|(p, s)| rect_from_pos_size(p.x, p.y, s.width, s.height))
        .or_else(|| win_surface::get_window_outer_rect(window))
    else {
        return false;
    };
    let Some(monitor) = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
    else {
        return false;
    };
    let mp = monitor.position();
    let ms = monitor.size();
    let wa = monitor.work_area();
    let full = rect_from_pos_size(mp.x, mp.y, ms.width, ms.height);
    let work = rect_from_pos_size(wa.position.x, wa.position.y, wa.size.width, wa.size.height);
    is_rect_expanded_for_monitor(win_rect, full, work)
}

pub fn is_main_corner_square() -> bool {
    LAST_MAIN_CORNER_STATE.load(Ordering::Relaxed) == 1
}

/// Syncs Win11 DWM corner rounding (`DWMWCP_DONOTROUND` when expanded, `DWMWCP_ROUND` when floating),
/// enforces opaque WebView2 background when entering expanded mode, and notifies frontend.
pub fn sync_main_window_corners(window: &tauri::Window) -> bool {
    let expanded = is_main_window_expanded(window);
    win_surface::apply_window_corner_preference(window, expanded);
    let next_state = if expanded { 1u8 } else { 2u8 };
    let prev = LAST_MAIN_CORNER_STATE.swap(next_state, Ordering::SeqCst);
    if expanded && prev != 1 {
        let app = window.app_handle();
        crate::power_mem::apply_main_webview_bg_color(app, current_main_bg_rgb(app));
    }
    if prev != next_state {
        let _ = window
            .app_handle()
            .emit_to("main", "slate:window-maximized-changed", expanded);
    }
    expanded
}

#[tauri::command]
pub fn get_main_window_maximized(app: tauri::AppHandle) -> bool {
    app.get_window("main")
        .map(|w| is_main_window_expanded(&w))
        .unwrap_or(false)
}

#[tauri::command]
pub async fn surface_get_state(app: tauri::AppHandle) -> SurfaceStatePayload {
    let (global_shell, manual_seed) = app
        .try_state::<SettingsState>()
        .and_then(|s| {
            s.0.lock().ok().map(|g| {
                (
                    normalize_surface_shell(&g.surface_shell).to_string(),
                    g.material_you_seed.clone(),
                )
            })
        })
        .unwrap_or_else(|| (SHELL_SLATE_NOIR.to_string(), None));

    let (runtime_shell, resolved, source) = app
        .try_state::<SurfaceState>()
        .and_then(|s| {
            s.0.lock().ok().map(|c| {
                (
                    resolve_cached_runtime_shell(c.active_runtime_shell.as_deref(), &global_shell),
                    c.resolved_seed_hex.clone(),
                    c.seed_source.clone(),
                )
            })
        })
        .unwrap_or_else(|| {
            (
                global_shell.clone(),
                DEFAULT_FALLBACK_SEED.to_string(),
                "default".to_string(),
            )
        });

    let (final_seed, final_source) = if let Some(ref m) = manual_seed {
        (m.clone(), "manual".to_string())
    } else {
        (resolved, source)
    };

    build_payload(&runtime_shell, &global_shell, manual_seed, final_seed, final_source).0
}

/// Applies an effective per-space shell at runtime WITHOUT modifying global `settings.surface_shell`.
#[tauri::command]
pub async fn surface_apply_runtime(
    app: tauri::AppHandle,
    shell: String,
) -> Result<SurfaceStatePayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (global_shell, manual_seed) = {
            let state = app.state::<SettingsState>();
            let guard = state
                .0
                .lock()
                .map_err(|_| "SettingsState lock poisoned".to_string())?;
            (
                normalize_surface_shell(&guard.surface_shell).to_string(),
                guard.material_you_seed.clone(),
            )
        };

        let effective_shell = normalize_surface_shell(&shell).to_string();

        let (prev_seed, prev_source, prev_extracted) = {
            let surface_state = app.state::<SurfaceState>();
            surface_state
                .0
                .lock()
                .map(|c| (c.resolved_seed_hex.clone(), c.seed_source.clone(), c.extracted_once))
                .unwrap_or_else(|_| (DEFAULT_FALLBACK_SEED.to_string(), "default".to_string(), false))
        };

        let (resolved_seed, source, extracted_now) =
            if let Some(ref manual) = manual_seed {
                (manual.clone(), "manual".to_string(), prev_extracted)
            } else if effective_shell == SHELL_MATERIAL_YOU && !prev_extracted {
                let (hex, src) = win_surface::extract_seed();
                (hex, src.to_string(), true)
            } else if effective_shell == SHELL_NATIVE_FLUENT && !prev_extracted {
                let (hex, src) = win_surface::read_windows_accent_or_default();
                (hex, src.to_string(), prev_extracted)
            } else {
                (prev_seed, prev_source, prev_extracted)
            };

        let (payload, my_bg) = build_payload(
            &effective_shell,
            &global_shell,
            manual_seed,
            resolved_seed.clone(),
            source.clone(),
        );
        apply_main_surface(&app, &effective_shell, my_bg, false);

        {
            let surface_state = app.state::<SurfaceState>();
            if let Ok(mut cache) = surface_state.0.lock() {
                cache.active_runtime_shell = Some(effective_shell);
                cache.resolved_seed_hex = resolved_seed;
                cache.seed_source = source;
                cache.extracted_once = extracted_now;
            }
        }

        let _ = app.emit("surface-changed", &payload);
        Ok(payload)
    })
    .await
    .map_err(|e| format!("surface_apply_runtime task failed: {e}"))?
}

#[tauri::command]
pub async fn surface_set_shell(
    app: tauri::AppHandle,
    shell: String,
    seed: Option<String>,
    runtime_shell: Option<String>,
) -> Result<SurfaceStatePayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let next_shell = normalize_surface_shell(&shell).to_string();
        let effective_runtime = runtime_shell
            .as_deref()
            .map(normalize_surface_shell)
            .unwrap_or(&next_shell)
            .to_string();

        let mut updated = {
            let state = app.state::<SettingsState>();
            let guard = state
                .0
                .lock()
                .map_err(|_| "SettingsState lock poisoned".to_string())?;
            guard.clone()
        };

        updated.surface_shell = next_shell.clone();
        if let Some(raw_seed) = seed {
            let trimmed = raw_seed.trim();
            if trimmed.is_empty() {
                updated.material_you_seed = None;
            } else {
                updated.material_you_seed = normalize_hex_color(trimmed);
            }
        }

        save_settings_atomic(&app, &updated)?;
        {
            let state = app.state::<SettingsState>();
            let mut guard = state
                .0
                .lock()
                .map_err(|_| "SettingsState lock poisoned".to_string())?;
            *guard = updated.clone();
        }

        let (prev_seed, prev_source, prev_extracted) = {
            let surface_state = app.state::<SurfaceState>();
            surface_state
                .0
                .lock()
                .map(|c| (c.resolved_seed_hex.clone(), c.seed_source.clone(), c.extracted_once))
                .unwrap_or_else(|_| (DEFAULT_FALLBACK_SEED.to_string(), "default".to_string(), false))
        };

        let (resolved_seed, source, extracted_now) =
            if let Some(ref manual) = updated.material_you_seed {
                (manual.clone(), "manual".to_string(), prev_extracted)
            } else if effective_runtime == SHELL_MATERIAL_YOU
                && (!prev_extracted || prev_source == "manual")
            {
                let (hex, src) = win_surface::extract_seed();
                (hex, src.to_string(), true)
            } else if effective_runtime == SHELL_NATIVE_FLUENT && !prev_extracted {
                let (hex, src) = win_surface::read_windows_accent_or_default();
                (hex, src.to_string(), prev_extracted)
            } else if prev_source == "manual" {
                (DEFAULT_FALLBACK_SEED.to_string(), "default".to_string(), prev_extracted)
            } else {
                (prev_seed, prev_source, prev_extracted)
            };

        let (payload, my_bg) = build_payload(
            &effective_runtime,
            &next_shell,
            updated.material_you_seed.clone(),
            resolved_seed.clone(),
            source.clone(),
        );
        apply_main_surface(&app, &effective_runtime, my_bg, false);

        {
            let surface_state = app.state::<SurfaceState>();
            if let Ok(mut cache) = surface_state.0.lock() {
                cache.active_runtime_shell = Some(effective_runtime);
                cache.resolved_seed_hex = resolved_seed;
                cache.seed_source = source;
                cache.extracted_once = extracted_now;
            }
        }

        let _ = app.emit("surface-changed", &payload);
        Ok(payload)
    })
    .await
    .map_err(|e| format!("surface_set_shell task failed: {e}"))?
}

#[tauri::command]
pub async fn surface_refresh_wallpaper_color(
    app: tauri::AppHandle,
) -> Result<SurfaceStatePayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut updated = {
            let state = app.state::<SettingsState>();
            let guard = state
                .0
                .lock()
                .map_err(|_| "SettingsState lock poisoned".to_string())?;
            guard.clone()
        };
        updated.material_you_seed = None;

        save_settings_atomic(&app, &updated)?;
        {
            let state = app.state::<SettingsState>();
            let mut guard = state
                .0
                .lock()
                .map_err(|_| "SettingsState lock poisoned".to_string())?;
            *guard = updated.clone();
        }

        let (hex, src) = win_surface::extract_seed();
        let global_shell = normalize_surface_shell(&updated.surface_shell).to_string();
        let runtime_shell = {
            let surface_state = app.state::<SurfaceState>();
            surface_state
                .0
                .lock()
                .map(|c| resolve_cached_runtime_shell(c.active_runtime_shell.as_deref(), &global_shell))
                .unwrap_or_else(|_| global_shell.clone())
        };
        let (payload, my_bg) =
            build_payload(&runtime_shell, &global_shell, None, hex.clone(), src.to_string());
        apply_main_surface(&app, &runtime_shell, my_bg, false);

        {
            let surface_state = app.state::<SurfaceState>();
            if let Ok(mut cache) = surface_state.0.lock() {
                cache.resolved_seed_hex = hex;
                cache.seed_source = src.to_string();
                cache.extracted_once = true;
            }
        }

        let _ = app.emit("surface-changed", &payload);
        Ok(payload)
    })
    .await
    .map_err(|e| format!("surface_refresh task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn test_shell_validation_and_dark_mode() {
        assert_eq!(normalize_surface_shell("slate-noir"), SHELL_SLATE_NOIR);
        assert_eq!(normalize_surface_shell("material-you"), SHELL_MATERIAL_YOU);
        assert_eq!(normalize_surface_shell("native-fluent"), SHELL_NATIVE_FLUENT);
        assert_eq!(normalize_surface_shell("soft-paper"), SHELL_SOFT_PAPER);
        // Legacy Liquid Glass and unknown names must gracefully fall back to slate-noir.
        assert_eq!(normalize_surface_shell("liquid-glass"), SHELL_SLATE_NOIR);
        assert_eq!(normalize_surface_shell("LIQUID-GLASS"), SHELL_SLATE_NOIR);
        assert_eq!(normalize_surface_shell("unknown-shell"), SHELL_SLATE_NOIR);
        assert_eq!(normalize_surface_shell(""), SHELL_SLATE_NOIR);

        assert!(immersive_dark_for_shell(SHELL_SLATE_NOIR));
        assert!(immersive_dark_for_shell(SHELL_MATERIAL_YOU));
        assert!(immersive_dark_for_shell(SHELL_NATIVE_FLUENT));
        assert!(!immersive_dark_for_shell(SHELL_SOFT_PAPER));
    }

    #[test]
    fn test_resolve_effective_shell_preserves_global() {
        assert_eq!(resolve_effective_shell(SHELL_SLATE_NOIR, None), SHELL_SLATE_NOIR);
        assert_eq!(
            resolve_effective_shell(SHELL_SLATE_NOIR, Some(SHELL_SOFT_PAPER)),
            SHELL_SOFT_PAPER
        );
        assert_eq!(
            resolve_effective_shell(SHELL_MATERIAL_YOU, Some("liquid-glass")),
            SHELL_MATERIAL_YOU
        );
        assert_eq!(
            resolve_effective_shell(SHELL_NATIVE_FLUENT, Some("invalid")),
            SHELL_NATIVE_FLUENT
        );
    }

    #[test]
    fn test_surface_cache_uninitialized_falls_back_to_global_shell() {
        let cache = SurfaceCache::default();
        assert!(cache.active_runtime_shell.is_none());
        assert_eq!(
            resolve_cached_runtime_shell(cache.active_runtime_shell.as_deref(), SHELL_MATERIAL_YOU),
            SHELL_MATERIAL_YOU
        );
        assert_eq!(
            resolve_cached_runtime_shell(cache.active_runtime_shell.as_deref(), SHELL_SOFT_PAPER),
            SHELL_SOFT_PAPER
        );
        assert_eq!(
            resolve_cached_runtime_shell(Some(SHELL_NATIVE_FLUENT), SHELL_SOFT_PAPER),
            SHELL_NATIVE_FLUENT
        );
    }

    #[test]
    fn test_parse_win32_accent_dword() {
        assert_eq!(parse_win32_accent_dword(0xFF_F6_82_3B), "#3B82F6");
        assert_eq!(parse_win32_accent_dword(0xFF_11_22_33), "#332211");
    }

    #[test]
    fn test_pick_dominant_hue_color_ignores_neutrals() {
        let mut rgba = Vec::new();
        for _ in 0..40 {
            rgba.extend_from_slice(&[5, 5, 5, 255]);
            rgba.extend_from_slice(&[250, 250, 250, 255]);
            rgba.extend_from_slice(&[128, 128, 128, 255]);
        }
        for _ in 0..12 {
            rgba.extend_from_slice(&[20, 184, 166, 255]);
        }
        for _ in 0..3 {
            rgba.extend_from_slice(&[240, 80, 60, 255]);
        }
        let picked = pick_dominant_hue_color(&rgba).expect("dominant hue found");
        assert_eq!(picked, "#14B8A6");
    }

    #[test]
    fn test_build_material_you_tokens() {
        let (tokens, bg_rgb) = build_material_you_tokens("#3B82F6");
        assert!(tokens.bg.starts_with('#') && tokens.bg.len() == 7);
        assert!(tokens.surface.starts_with('#') && tokens.surface.len() == 7);
        assert!(tokens.surface_elevated.starts_with('#') && tokens.surface_elevated.len() == 7);
        assert!(tokens.surface_hover.starts_with('#') && tokens.surface_hover.len() == 7);
        assert!(tokens.accent.starts_with('#') && tokens.accent.len() == 7);
        assert!(tokens.accent_soft.starts_with("rgba("));
        assert!(tokens.border.starts_with("rgba("));

        let (_, _, bg_l) = rgb_to_hsl_f(bg_rgb.0, bg_rgb.1, bg_rgb.2);
        let (sr, sg, sb) = parse_hex_rgb(&tokens.surface);
        let (_, _, surf_l) = rgb_to_hsl_f(sr, sg, sb);
        let (tr, tg, tb) = parse_hex_rgb(&tokens.text);
        let (_, _, text_l) = rgb_to_hsl_f(tr, tg, tb);
        assert!(bg_l < surf_l && surf_l < text_l);
    }

    #[test]
    fn test_extract_seed_missing_and_corrupt_wallpaper_safe() {
        let missing = std::env::temp_dir().join("slate_definitely_missing_wallpaper_12345.jpg");
        let (hex_missing, src_missing) = win_surface::extract_seed_from_path_with_timeout(
            Some(missing),
            Duration::from_millis(WALLPAPER_EXTRACT_TIMEOUT_MS),
        );
        assert!(normalize_hex_color(&hex_missing).is_some());
        assert_ne!(src_missing, "wallpaper");

        let corrupt = std::env::temp_dir().join("slate_surface_corrupt_wallpaper_test.jpg");
        let _ = std::fs::write(&corrupt, b"NOT_A_VALID_IMAGE_HEADER_12345");
        let (hex_corrupt, src_corrupt) = win_surface::extract_seed_from_path_with_timeout(
            Some(corrupt.clone()),
            Duration::from_millis(WALLPAPER_EXTRACT_TIMEOUT_MS),
        );
        let _ = std::fs::remove_file(&corrupt);
        assert!(normalize_hex_color(&hex_corrupt).is_some());
        assert_ne!(src_corrupt, "wallpaper");
    }

    #[test]
    fn test_rect_fills_monitor_or_work_area_with_tolerance() {
        let full = super::rect_from_pos_size(0, 0, 1920, 1080);
        let work = super::rect_from_pos_size(0, 0, 1920, 1032);

        assert!(super::is_rect_expanded_for_monitor(full, full, work));
        assert!(super::is_rect_expanded_for_monitor(work, full, work));

        let within_tol = super::PhysicalRectI32 {
            left: 1,
            top: 0,
            right: 1918,
            bottom: 1034,
        };
        assert!(super::is_rect_expanded_for_monitor(within_tol, full, work));

        let gap_3px = super::PhysicalRectI32 {
            left: 3,
            top: 0,
            right: 1920,
            bottom: 1080,
        };
        assert!(!super::is_rect_expanded_for_monitor(gap_3px, full, work));

        // Negative-origin secondary monitor
        let left_full = super::rect_from_pos_size(-1920, 0, 1920, 1080);
        let left_work = super::rect_from_pos_size(-1920, 0, 1920, 1040);
        assert!(super::is_rect_expanded_for_monitor(
            super::rect_from_pos_size(-1920, 0, 1920, 1040),
            left_full,
            left_work
        ));

        // Floating window must keep rounded corners
        let floating = super::rect_from_pos_size(120, 80, 1280, 720);
        assert!(!super::is_rect_expanded_for_monitor(floating, full, work));
    }
}
