//! Per-space App Launcher backend: Start Menu scanner, icon cache, ShellExecuteW launcher.

use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use tauri::Manager;

const APP_ICONS_CACHE_DIR: &str = "app-icons";
const MAX_SCAN_DEPTH: usize = 5;
const MAX_CUSTOM_ICON_BYTES: u64 = 15 * 1024 * 1024;
const MAX_CACHED_ICON_BYTES: u64 = 512 * 1024;
const MAX_ICON_DIM: u32 = 64;
const MAX_CUSTOM_ICON_DIM: u32 = 128;

const ALLOWED_APP_EXTS: &[&str] = &["exe", "lnk", "bat", "cmd", "msc"];
const ALLOWED_ICON_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "ico", "bmp", "gif"];

const NOISE_NAME_KEYWORDS: &[&str] = &[
    "uninstall",
    "удалить",
    "деинсталлир",
    "видалити",
    "readme",
    "help",
    "справка",
    "довідка",
    "documentation",
    "manual",
    "website",
    "web site",
    "сайт",
    "license",
    "лицензи",
    "ліценз",
    "changelog",
    "release notes",
    "eula",
    "support",
    "repair",
    "восстанов",
    "віднов",
];

const GENERIC_TARGET_EXES: &[&str] = &[
    "update.exe",
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "wt.exe",
    "conhost.exe",
    "explorer.exe",
    "rundll32.exe",
    "chrome_proxy.exe",
    "msedge_proxy.exe",
    "javaw.exe",
    "python.exe",
    "pythonw.exe",
    "wscript.exe",
    "cscript.exe",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScannedAppEntry {
    pub name: String,
    pub path: String,
    pub target_path: String,
    pub icon_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedAppEntry {
    pub name: String,
    pub path: String,
    pub icon_path: Option<String>,
}

#[derive(Debug, Clone)]
struct RawShortcutCandidate {
    name: String,
    path: PathBuf,
    target_path: String,
    args: String,
}

pub(crate) fn app_icons_cache_dir_pub(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app_icons_cache_dir(app)
}

pub(crate) fn ensure_cached_icon_in_dir(cache_dir: &Path, path: &str) -> Option<String> {
    let _com = win_apps::StaComGuard::init();
    win_apps::ensure_cached_app_icon(cache_dir, path, None)
}

fn app_icons_cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve cache directory: {e}"))?
        .join(APP_ICONS_CACHE_DIR);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create icon cache directory: {e}"))?;
    Ok(dir)
}

fn hash_hex_16(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    for byte in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

fn write_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create parent dir: {e}"))?;
    }
    let tmp = target.with_extension(format!("tmp.{}", std::process::id()));
    let write_res = (|| -> Result<(), String> {
        let mut f = File::create(&tmp).map_err(|e| format!("Failed to create temp file: {e}"))?;
        f.write_all(bytes)
            .map_err(|e| format!("Failed to write temp file: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("Failed to flush temp file: {e}"))?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if target.exists() {
        let _ = fs::remove_file(target);
    }
    fs::rename(&tmp, target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to finalize cached icon: {e}")
    })
}

fn is_allowed_app_ext(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| ALLOWED_APP_EXTS.contains(&s.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn is_lnk_ext(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| s.eq_ignore_ascii_case("lnk"))
        .unwrap_or(false)
}

pub fn derive_app_display_name(path: &Path) -> String {
    let raw = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .trim();
    if raw.is_empty() {
        return path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("App")
            .to_string();
    }
    raw.to_string()
}

pub fn is_noise_app_shortcut(name: &str, target_path: &str) -> bool {
    let lower_name = name.trim().to_lowercase();
    if lower_name.is_empty() {
        return true;
    }
    if NOISE_NAME_KEYWORDS.iter().any(|kw| lower_name.contains(kw)) {
        return true;
    }
    let trimmed_target = target_path.trim().trim_matches('"').trim();
    if !trimmed_target.is_empty() {
        let fname = Path::new(trimmed_target)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if (fname.starts_with("unins") && fname.ends_with(".exe"))
            || fname == "msiexec.exe"
            || fname == "hh.exe"
        {
            return true;
        }
    }
    false
}

fn is_generic_target_exe(target_path: &str) -> bool {
    let fname = Path::new(target_path.trim().trim_matches('"'))
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    GENERIC_TARGET_EXES.contains(&fname.as_str())
}

fn start_menu_program_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for var in ["PROGRAMDATA", "APPDATA"] {
        if let Some(base) = std::env::var_os(var) {
            let candidate = PathBuf::from(base)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs");
            if candidate.is_dir() {
                roots.push(candidate);
            }
        }
    }
    roots
}

fn collect_lnk_files_recursive(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > MAX_SCAN_DEPTH {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if ft.is_dir() {
            if !ft.is_symlink() && depth < MAX_SCAN_DEPTH {
                collect_lnk_files_recursive(&path, depth + 1, out);
            }
            continue;
        }
        if ft.is_file() && is_lnk_ext(&path) {
            out.push(path);
        }
    }
}

fn dedupe_and_sort_apps(candidates: Vec<RawShortcutCandidate>) -> Vec<RawShortcutCandidate> {
    let mut by_name: HashMap<String, RawShortcutCandidate> = HashMap::new();

    for cand in candidates {
        let clean_name = cand.name.trim();
        if clean_name.is_empty() || is_noise_app_shortcut(clean_name, &cand.target_path) {
            continue;
        }
        let name_key = clean_name.to_lowercase();
        let cand_len = cand.path.to_string_lossy().chars().count();
        if let Some(existing) = by_name.get_mut(&name_key) {
            if cand_len < existing.path.to_string_lossy().chars().count() {
                *existing = cand;
            }
        } else {
            by_name.insert(name_key, cand);
        }
    }

    let mut seen_targets: HashSet<String> = HashSet::new();
    let mut ordered: Vec<RawShortcutCandidate> = by_name.into_values().collect();
    // Prefer shorter shortcut path first when two distinct names point at the same direct .exe.
    ordered.sort_by_key(|c| c.path.to_string_lossy().chars().count());

    let mut deduped = Vec::with_capacity(ordered.len());
    for cand in ordered {
        let trimmed_target = cand.target_path.trim().trim_matches('"').trim();
        let should_dedupe_target = !trimmed_target.is_empty()
            && cand.args.trim().is_empty()
            && trimmed_target.to_ascii_lowercase().ends_with(".exe")
            && !is_generic_target_exe(trimmed_target);
        if should_dedupe_target {
            let tkey = trimmed_target.to_ascii_lowercase();
            if !seen_targets.insert(tkey) {
                continue;
            }
        }
        deduped.push(cand);
    }

    deduped.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });
    deduped
}

fn encode_rgba_icon_png(width: u32, height: u32, rgba: Vec<u8>, max_dim: u32) -> Option<Vec<u8>> {
    let img_buf = image::RgbaImage::from_raw(width, height, rgba)?;
    let mut dyn_img = DynamicImage::ImageRgba8(img_buf);
    if width > max_dim || height > max_dim {
        dyn_img = dyn_img.resize(max_dim, max_dim, FilterType::Lanczos3);
    }
    let mut out = Vec::new();
    dyn_img
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .ok()?;
    if out.len() > 64 { Some(out) } else { None }
}

fn cache_custom_image_to_dir(cache_dir: &Path, image_path: &Path) -> Result<String, String> {
    if !image_path.is_file() {
        return Err("file_not_found".to_string());
    }
    let ext = image_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !ALLOWED_ICON_EXTS.contains(&ext.as_str()) {
        return Err("unsupported_image_format".to_string());
    }
    let meta = fs::metadata(image_path).map_err(|e| format!("Failed to inspect image: {e}"))?;
    if meta.len() > MAX_CUSTOM_ICON_BYTES {
        return Err("image_too_large".to_string());
    }

    let raw_bytes = fs::read(image_path).map_err(|e| format!("Failed to read image: {e}"))?;
    let mut hasher = Sha256::new();
    hasher.update(&raw_bytes);
    let digest = hasher.finalize();
    let mut content_hex = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(content_hex, "{b:02x}");
    }
    let target = cache_dir.join(format!("custom_{content_hex}.png"));
    if target.is_file() && fs::metadata(&target).map(|m| m.len() > 64).unwrap_or(false) {
        return Ok(target.to_string_lossy().into_owned());
    }

    let mut img =
        image::load_from_memory(&raw_bytes).map_err(|e| format!("Failed to decode image: {e}"))?;
    if img.width() > MAX_CUSTOM_ICON_DIM || img.height() > MAX_CUSTOM_ICON_DIM {
        img = img.resize(MAX_CUSTOM_ICON_DIM, MAX_CUSTOM_ICON_DIM, FilterType::Lanczos3);
    }
    let mut png_bytes = Vec::new();
    img.write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
        .map_err(|e| format!("Failed to encode icon PNG: {e}"))?;
    write_bytes_atomic(&target, &png_bytes)?;
    Ok(target.to_string_lossy().into_owned())
}

#[cfg(windows)]
mod win_apps {
    use super::{MAX_ICON_DIM, encode_rgba_icon_png, hash_hex_16, write_bytes_atomic};
    use std::fs;
    use std::mem::size_of;
    use std::path::Path;
    use windows::Win32::Foundation::{HWND, MAX_PATH};
    use windows::Win32::Graphics::Gdi::{
        BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CreateCompatibleDC, DIB_RGB_COLORS,
        DeleteDC, DeleteObject, GetDIBits, GetObjectW, HBITMAP, HDC, HGDIOBJ,
    };
    use windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES;
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoUninitialize, IPersistFile, STGM_READ,
    };
    use windows::Win32::UI::Controls::{IImageList, ILD_TRANSPARENT};
    use windows::Win32::UI::Shell::{
        IShellLinkW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGFI_SYSICONINDEX, SHGetFileInfoW,
        SHGetImageList, SHIL_EXTRALARGE, ShellExecuteW, ShellLink,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        DestroyIcon, GetIconInfo, HICON, ICONINFO, SW_SHOWNORMAL,
    };
    use windows::core::{Interface, PCWSTR, w};

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn utf16_buf_to_string(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len]).trim().to_string()
    }

    pub struct StaComGuard {
        did_init: bool,
    }

    impl StaComGuard {
        pub fn init() -> Self {
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            Self {
                did_init: hr.0 == 0 || hr.0 == 1,
            }
        }
    }

    impl Drop for StaComGuard {
        fn drop(&mut self) {
            if self.did_init {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    struct IconGuard(HICON);
    impl Drop for IconGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                let _ = unsafe { DestroyIcon(self.0) };
            }
        }
    }

    struct BitmapGuard(HBITMAP);
    impl Drop for BitmapGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                let _ = unsafe { DeleteObject(HGDIOBJ(self.0.0)) };
            }
        }
    }

    struct DcGuard(HDC);
    impl Drop for DcGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                let _ = unsafe { DeleteDC(self.0) };
            }
        }
    }

    unsafe fn read_bitmap_bgra(
        dc: HDC,
        bitmap: HBITMAP,
        width: u32,
        height: u32,
    ) -> Option<Vec<u8>> {
        let mut bi = BITMAPINFO::default();
        bi.bmiHeader = BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32), // top-down
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        };
        let mut buf = vec![0u8; (width as usize) * (height as usize) * 4];
        let rows = unsafe {
            GetDIBits(
                dc,
                bitmap,
                0,
                height,
                Some(buf.as_mut_ptr() as *mut _),
                &mut bi,
                DIB_RGB_COLORS,
            )
        };
        if rows == 0 { None } else { Some(buf) }
    }

    fn hicon_to_png(hicon: HICON) -> Option<Vec<u8>> {
        let mut icon_info = ICONINFO::default();
        if unsafe { GetIconInfo(hicon, &mut icon_info) }.is_err() {
            return None;
        }
        let _color_guard = BitmapGuard(icon_info.hbmColor);
        let _mask_guard = BitmapGuard(icon_info.hbmMask);

        if icon_info.hbmColor.is_invalid() {
            return None;
        }

        let mut bmp = BITMAP::default();
        let got = unsafe {
            GetObjectW(
                HGDIOBJ(icon_info.hbmColor.0),
                size_of::<BITMAP>() as i32,
                Some(&mut bmp as *mut _ as *mut _),
            )
        };
        if got == 0 || bmp.bmWidth <= 0 || bmp.bmHeight <= 0 {
            return None;
        }

        let width = bmp.bmWidth as u32;
        let height = bmp.bmHeight as u32;
        if width > 512 || height > 512 {
            return None;
        }

        let dc = unsafe { CreateCompatibleDC(None) };
        if dc.0.is_null() {
            return None;
        }
        let _dc_guard = DcGuard(dc);

        let mut bgra = unsafe { read_bitmap_bgra(dc, icon_info.hbmColor, width, height) }?;
        let has_alpha = bgra.chunks_exact(4).any(|px| px[3] != 0);
        if !has_alpha {
            let mask_bgra = if !icon_info.hbmMask.is_invalid() {
                unsafe { read_bitmap_bgra(dc, icon_info.hbmMask, width, height) }
            } else {
                None
            };
            if let Some(mask) = mask_bgra {
                for (px, mpx) in bgra.chunks_exact_mut(4).zip(mask.chunks_exact(4)) {
                    px[3] = if mpx[0] == 0 { 255 } else { 0 };
                }
            } else {
                for px in bgra.chunks_exact_mut(4) {
                    px[3] = 255;
                }
            }
        }

        for px in bgra.chunks_exact_mut(4) {
            px.swap(0, 2); // BGRA -> RGBA
        }

        encode_rgba_icon_png(width, height, bgra, MAX_ICON_DIM)
    }

    fn extract_icon_png_from_path(path: &str) -> Option<Vec<u8>> {
        let trimmed = path.trim();
        if trimmed.is_empty() || trimmed.len() > (MAX_PATH as usize * 4) {
            return None;
        }
        let wide = to_wide_null(trimmed);

        // Prefer 48x48 crisp icon from SHIL_EXTRALARGE system image list.
        let mut sfi = SHFILEINFOW::default();
        let idx_ok = unsafe {
            SHGetFileInfoW(
                PCWSTR(wide.as_ptr()),
                FILE_FLAGS_AND_ATTRIBUTES(0),
                Some(&mut sfi),
                size_of::<SHFILEINFOW>() as u32,
                SHGFI_SYSICONINDEX,
            )
        };
        if idx_ok != 0
            && let Ok(list) = unsafe { SHGetImageList::<IImageList>(SHIL_EXTRALARGE as i32) }
            && let Ok(hicon) = unsafe { list.GetIcon(sfi.iIcon, ILD_TRANSPARENT.0) }
            && !hicon.is_invalid()
        {
            let _guard = IconGuard(hicon);
            if let Some(png) = hicon_to_png(hicon) {
                return Some(png);
            }
        }

        // Fallback to standard 32x32 SHGFI_LARGEICON.
        let mut sfi_fallback = SHFILEINFOW::default();
        let ok = unsafe {
            SHGetFileInfoW(
                PCWSTR(wide.as_ptr()),
                FILE_FLAGS_AND_ATTRIBUTES(0),
                Some(&mut sfi_fallback),
                size_of::<SHFILEINFOW>() as u32,
                SHGFI_ICON | SHGFI_LARGEICON,
            )
        };
        if ok == 0 || sfi_fallback.hIcon.is_invalid() {
            return None;
        }
        let _guard = IconGuard(sfi_fallback.hIcon);
        hicon_to_png(sfi_fallback.hIcon)
    }

    pub fn ensure_cached_app_icon(
        cache_dir: &Path,
        primary_path: &str,
        fallback_target: Option<&str>,
    ) -> Option<String> {
        let key = hash_hex_16(&primary_path.trim().to_lowercase());
        let target_png = cache_dir.join(format!("app_{key}.png"));
        if target_png.is_file()
            && fs::metadata(&target_png)
                .map(|m| m.len() > 64)
                .unwrap_or(false)
        {
            return Some(target_png.to_string_lossy().into_owned());
        }

        let png = extract_icon_png_from_path(primary_path).or_else(|| {
            fallback_target
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case(primary_path.trim()))
                .and_then(extract_icon_png_from_path)
        })?;

        write_bytes_atomic(&target_png, &png).ok()?;
        Some(target_png.to_string_lossy().into_owned())
    }

    pub fn resolve_lnk_shortcut(lnk_path: &Path) -> Option<(String, String, String)> {
        let wide_path = to_wide_null(&lnk_path.to_string_lossy());
        unsafe {
            let link: IShellLinkW =
                CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
            let persist: IPersistFile = link.cast().ok()?;
            persist.Load(PCWSTR(wide_path.as_ptr()), STGM_READ).ok()?;

            let mut path_buf = vec![0u16; 1024];
            let mut args_buf = vec![0u16; 2048];
            let mut dir_buf = vec![0u16; 1024];
            let _ = link.GetPath(&mut path_buf, std::ptr::null_mut(), 0);
            let _ = link.GetArguments(&mut args_buf);
            let _ = link.GetWorkingDirectory(&mut dir_buf);

            Some((
                utf16_buf_to_string(&path_buf),
                utf16_buf_to_string(&args_buf),
                utf16_buf_to_string(&dir_buf),
            ))
        }
    }

    pub fn shell_launch_app(
        file_path: &Path,
        args: Option<&str>,
        work_dir: Option<&Path>,
    ) -> Result<(), String> {
        let _com = StaComGuard::init();
        let file_w = to_wide_null(&file_path.to_string_lossy());
        let args_w = args
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(to_wide_null);
        let args_ptr = args_w
            .as_ref()
            .map(|v| PCWSTR(v.as_ptr()))
            .unwrap_or_else(PCWSTR::null);
        let dir_w = work_dir
            .filter(|p| p.is_dir())
            .map(|p| to_wide_null(&p.to_string_lossy()));
        let dir_ptr = dir_w
            .as_ref()
            .map(|v| PCWSTR(v.as_ptr()))
            .unwrap_or_else(PCWSTR::null);

        let hinst = unsafe {
            ShellExecuteW(
                HWND::default(),
                w!("open"),
                PCWSTR(file_w.as_ptr()),
                args_ptr,
                dir_ptr,
                SW_SHOWNORMAL,
            )
        };
        let code = hinst.0 as isize;
        if code <= 32 {
            return Err(format!("ShellExecuteW failed with code {code}"));
        }
        Ok(())
    }

    pub fn reveal_in_explorer(path: &Path) -> Result<(), String> {
        let _com = StaComGuard::init();
        let (exe_w, param_w) = if path.exists() {
            let param = format!("/select,\"{}\"", path.to_string_lossy());
            (to_wide_null("explorer.exe"), to_wide_null(&param))
        } else if let Some(parent) = path.parent().filter(|p| p.is_dir()) {
            let param = format!("\"{}\"", parent.to_string_lossy());
            (to_wide_null("explorer.exe"), to_wide_null(&param))
        } else {
            return Err("file_not_found".to_string());
        };

        let hinst = unsafe {
            ShellExecuteW(
                HWND::default(),
                w!("open"),
                PCWSTR(exe_w.as_ptr()),
                PCWSTR(param_w.as_ptr()),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        let code = hinst.0 as isize;
        if code <= 32 {
            return Err(format!("explorer.exe failed with code {code}"));
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod win_apps {
    use std::path::Path;

    pub struct StaComGuard;
    impl StaComGuard {
        pub fn init() -> Self {
            Self
        }
    }

    pub fn ensure_cached_app_icon(
        _cache_dir: &Path,
        _primary_path: &str,
        _fallback_target: Option<&str>,
    ) -> Option<String> {
        None
    }

    pub fn resolve_lnk_shortcut(_lnk_path: &Path) -> Option<(String, String, String)> {
        None
    }

    pub fn shell_launch_app(
        _file_path: &Path,
        _args: Option<&str>,
        _work_dir: Option<&Path>,
    ) -> Result<(), String> {
        Err("unsupported_platform".to_string())
    }

    pub fn reveal_in_explorer(_path: &Path) -> Result<(), String> {
        Err("unsupported_platform".to_string())
    }
}

#[tauri::command]
pub async fn scan_installed_apps(app: tauri::AppHandle) -> Result<Vec<ScannedAppEntry>, String> {
    let cache_dir = app_icons_cache_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _com = win_apps::StaComGuard::init();
        let mut lnk_paths = Vec::new();
        for root in start_menu_program_roots() {
            collect_lnk_files_recursive(&root, 0, &mut lnk_paths);
        }

        let mut candidates = Vec::with_capacity(lnk_paths.len());
        for path in lnk_paths {
            let name = derive_app_display_name(&path);
            if is_noise_app_shortcut(&name, "") {
                continue;
            }
            let (target_path, args, _work_dir) =
                win_apps::resolve_lnk_shortcut(&path).unwrap_or_default();
            if is_noise_app_shortcut(&name, &target_path) {
                continue;
            }
            candidates.push(RawShortcutCandidate {
                name,
                path,
                target_path,
                args,
            });
        }

        let deduped = dedupe_and_sort_apps(candidates);
        let mut out = Vec::with_capacity(deduped.len());
        for item in deduped {
            let path_str = item.path.to_string_lossy().into_owned();
            let fallback = if !item.target_path.is_empty() && Path::new(&item.target_path).is_file()
            {
                Some(item.target_path.as_str())
            } else {
                None
            };
            let icon_path = win_apps::ensure_cached_app_icon(&cache_dir, &path_str, fallback);
            out.push(ScannedAppEntry {
                name: item.name,
                path: path_str,
                target_path: item.target_path,
                icon_path,
            });
        }
        out
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn resolve_app_entry(
    app: tauri::AppHandle,
    path: String,
) -> Result<ResolvedAppEntry, String> {
    let trimmed = path.trim().trim_matches('"').trim().to_string();
    if trimmed.is_empty() {
        return Err("empty_path".to_string());
    }
    let path_buf = PathBuf::from(&trimmed);
    if !path_buf.is_file() {
        return Err("file_not_found".to_string());
    }
    if !is_allowed_app_ext(&path_buf) {
        return Err("unsupported_app_extension".to_string());
    }
    let cache_dir = app_icons_cache_dir(&app)?;

    tauri::async_runtime::spawn_blocking(move || {
        let _com = win_apps::StaComGuard::init();
        let name = derive_app_display_name(&path_buf);
        let path_str = path_buf.to_string_lossy().into_owned();
        let fallback_target = if is_lnk_ext(&path_buf) {
            win_apps::resolve_lnk_shortcut(&path_buf)
                .map(|(t, _, _)| t)
                .filter(|t| !t.is_empty() && Path::new(t).is_file())
        } else {
            None
        };
        let icon_path =
            win_apps::ensure_cached_app_icon(&cache_dir, &path_str, fallback_target.as_deref());
        Ok(ResolvedAppEntry {
            name,
            path: path_str,
            icon_path,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn launch_app(path: String, args: Option<String>) -> Result<(), String> {
    let trimmed = path.trim().trim_matches('"').trim().to_string();
    if trimmed.is_empty() {
        return Err("empty_path".to_string());
    }
    let path_buf = PathBuf::from(&trimmed);
    if !path_buf.is_file() {
        return Err("file_not_found".to_string());
    }
    if !is_allowed_app_ext(&path_buf) {
        return Err("unsupported_app_extension".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let _com = win_apps::StaComGuard::init();
        let work_dir = if is_lnk_ext(&path_buf) {
            win_apps::resolve_lnk_shortcut(&path_buf)
                .and_then(|(target, _, wd)| {
                    if !wd.is_empty() && Path::new(&wd).is_dir() {
                        Some(PathBuf::from(wd))
                    } else if !target.is_empty() {
                        Path::new(&target)
                            .parent()
                            .filter(|p| p.is_dir())
                            .map(Path::to_path_buf)
                    } else {
                        None
                    }
                })
                .or_else(|| path_buf.parent().map(Path::to_path_buf))
        } else {
            path_buf.parent().map(Path::to_path_buf)
        };
        win_apps::shell_launch_app(&path_buf, args.as_deref(), work_dir.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_app_folder(path: String) -> Result<(), String> {
    let trimmed = path.trim().trim_matches('"').trim().to_string();
    if trimmed.is_empty() {
        return Err("empty_path".to_string());
    }
    let path_buf = PathBuf::from(&trimmed);
    tauri::async_runtime::spawn_blocking(move || win_apps::reveal_in_explorer(&path_buf))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cache_custom_app_icon(
    app: tauri::AppHandle,
    image_path: String,
) -> Result<String, String> {
    let trimmed = image_path.trim().trim_matches('"').trim().to_string();
    if trimmed.is_empty() {
        return Err("empty_path".to_string());
    }
    let cache_dir = app_icons_cache_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        cache_custom_image_to_dir(&cache_dir, Path::new(&trimmed))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pick_app_executable(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let (title, filter_apps, filter_all) = match lang.as_str() {
        "en" => ("Choose program", "Programs & shortcuts", "All files"),
        "uk" => ("Вибрати програму", "Програми та ярлики", "Усі файли"),
        _ => ("Выбрать программу", "Программы и ярлыки", "Все файлы"),
    };
    let parent_win = app.get_webview_window("main");
    crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(
            rfd::FileDialog::new()
                .set_title(title)
                .add_filter(filter_apps, ALLOWED_APP_EXTS)
                .add_filter(filter_all, &["*"]),
            parent_win.as_ref(),
        )
        .pick_file()
        .map(|p| p.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub async fn pick_custom_app_icon(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let (title, filter_images) = match lang.as_str() {
        "en" => ("Choose app icon", "Images"),
        "uk" => ("Вибрати іконку програми", "Зображення"),
        _ => ("Выбрать иконку программы", "Изображения"),
    };
    let parent_win = app.get_webview_window("main");
    let picked = crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(
            rfd::FileDialog::new()
                .set_title(title)
                .add_filter(filter_images, ALLOWED_ICON_EXTS),
            parent_win.as_ref(),
        )
        .pick_file()
    })
    .await?;

    let Some(src_path) = picked else {
        return Ok(None);
    };
    let cache_dir = app_icons_cache_dir(&app)?;
    let cached = tauri::async_runtime::spawn_blocking(move || {
        cache_custom_image_to_dir(&cache_dir, &src_path)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(Some(cached))
}

#[tauri::command]
pub async fn load_app_icons(
    app: tauri::AppHandle,
    paths: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    let cache_dir = app_icons_cache_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(canon_dir) = fs::canonicalize(&cache_dir) else {
            return HashMap::new();
        };
        let mut out = HashMap::new();
        for raw in paths.into_iter().take(400) {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(canon) = fs::canonicalize(trimmed) else {
                continue;
            };
            if !canon.starts_with(&canon_dir) {
                continue;
            }
            let Ok(meta) = fs::metadata(&canon) else {
                continue;
            };
            if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_CACHED_ICON_BYTES {
                continue;
            }
            if let Ok(bytes) = fs::read(&canon) {
                let data_url = format!(
                    "data:image/png;base64,{}",
                    crate::system_app::encode_base64(&bytes)
                );
                out.insert(raw, data_url);
            }
        }
        out
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        RawShortcutCandidate, dedupe_and_sort_apps, derive_app_display_name, is_noise_app_shortcut,
    };
    use std::path::{Path, PathBuf};

    #[test]
    fn noise_shortcut_filter_rejects_junk_and_keeps_real_apps() {
        assert!(is_noise_app_shortcut("Uninstall Foo", ""));
        assert!(is_noise_app_shortcut("Удалить программу", ""));
        assert!(is_noise_app_shortcut("Деинсталлировать 7-Zip", ""));
        assert!(is_noise_app_shortcut("README", ""));
        assert!(is_noise_app_shortcut("Help", ""));
        assert!(is_noise_app_shortcut("Справка по программе", ""));
        assert!(is_noise_app_shortcut("User Manual", ""));
        assert!(is_noise_app_shortcut("Official Website", ""));
        assert!(is_noise_app_shortcut("License", ""));
        assert!(is_noise_app_shortcut("Changelog", ""));
        assert!(is_noise_app_shortcut("Release Notes", ""));
        assert!(is_noise_app_shortcut("EULA", ""));
        assert!(is_noise_app_shortcut("Support", ""));
        assert!(is_noise_app_shortcut("Repair Tool", ""));
        assert!(is_noise_app_shortcut("Foo App", r"C:\Apps\Foo\unins000.exe"));
        assert!(is_noise_app_shortcut("Remove Foo", r"C:\Windows\System32\msiexec.exe"));
        assert!(is_noise_app_shortcut("Docs", r"C:\Windows\hh.exe"));

        assert!(!is_noise_app_shortcut("Discord", r"C:\Users\u\AppData\Local\Discord\Update.exe"));
        assert!(!is_noise_app_shortcut("OBS Studio", r"C:\Program Files\obs-studio\bin\64bit\obs64.exe"));
        assert!(!is_noise_app_shortcut("Visual Studio Code", r"C:\Program Files\Microsoft VS Code\Code.exe"));
        assert!(!is_noise_app_shortcut("Windows Terminal", r"C:\Windows\System32\wt.exe"));
        assert!(!is_noise_app_shortcut("PowerShell", r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"));
        assert!(!is_noise_app_shortcut("Git Bash", r"C:\Program Files\Git\git-bash.exe"));
    }

    #[test]
    fn dedupe_and_sort_apps_merges_duplicates_and_keeps_distinct_wrappers() {
        let candidates = vec![
            RawShortcutCandidate {
                name: "OBS Studio".into(),
                path: PathBuf::from(r"C:\ProgramData\Microsoft\Windows\Start Menu\Programs\OBS Studio\OBS Studio.lnk"),
                target_path: r"C:\Program Files\obs-studio\bin\64bit\obs64.exe".into(),
                args: String::new(),
            },
            RawShortcutCandidate {
                name: "obs studio".into(),
                path: PathBuf::from(r"C:\Users\u\AppData\Roaming\OBS Studio.lnk"),
                target_path: r"C:\Program Files\obs-studio\bin\64bit\obs64.exe".into(),
                args: String::new(),
            },
            RawShortcutCandidate {
                name: "OBS (Alt)".into(),
                path: PathBuf::from(r"C:\ProgramData\Microsoft\Windows\Start Menu\Programs\OBS\OBS (Alt).lnk"),
                target_path: r"C:\Program Files\obs-studio\bin\64bit\obs64.exe".into(),
                args: String::new(),
            },
            RawShortcutCandidate {
                name: "Discord".into(),
                path: PathBuf::from(r"C:\Users\u\AppData\Roaming\Discord.lnk"),
                target_path: r"C:\Users\u\AppData\Local\Discord\Update.exe".into(),
                args: "--processStart Discord.exe".into(),
            },
            RawShortcutCandidate {
                name: "Slack".into(),
                path: PathBuf::from(r"C:\Users\u\AppData\Roaming\Slack.lnk"),
                target_path: r"C:\Users\u\AppData\Local\Slack\Update.exe".into(),
                args: "--processStart Slack.exe".into(),
            },
            RawShortcutCandidate {
                name: "Uninstall OBS".into(),
                path: PathBuf::from(r"C:\ProgramData\Uninstall OBS.lnk"),
                target_path: r"C:\Program Files\obs-studio\uninstall.exe".into(),
                args: String::new(),
            },
            RawShortcutCandidate {
                name: "Alpha".into(),
                path: PathBuf::from(r"C:\Users\u\AppData\Roaming\Alpha.lnk"),
                target_path: r"C:\Apps\Alpha\alpha.exe".into(),
                args: String::new(),
            },
        ];

        let res = dedupe_and_sort_apps(candidates);
        let names: Vec<&str> = res.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["Alpha", "Discord", "obs studio", "Slack"]);
    }

    #[test]
    fn derive_app_display_name_cleans_filenames() {
        assert_eq!(
            derive_app_display_name(Path::new(r"C:\Apps\Soundpad.exe")),
            "Soundpad"
        );
        assert_eq!(
            derive_app_display_name(Path::new(r"C:\Start Menu\Visual Studio Code.lnk")),
            "Visual Studio Code"
        );
    }
}
