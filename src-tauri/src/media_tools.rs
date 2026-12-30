//! Offline image converter and pure-Rust PDF tools (`image` + `resvg` + `lopdf`, no C/C++ sys crates).

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use image::codecs::ico::{IcoEncoder, IcoFrame};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::imageops::{self, FilterType as ResizeFilter};
use image::{
    ColorType, DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, ImageFormat,
    ImageReader, Rgb, RgbImage, Rgba, RgbaImage,
};
use lopdf::{dictionary, Document, Object, ObjectId, Stream};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

static TOAST_SEQ: AtomicU64 = AtomicU64::new(1);
static SVG_FONTDB: OnceLock<Arc<resvg::usvg::fontdb::Database>> = OnceLock::new();

const SUPPORTED_IMAGE_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff", "tga", "gif", "ico", "qoi", "svg",
];
const DEFAULT_ICO_SIZES: &[u32] = &[16, 32, 48, 64, 256];
const MAX_IMAGE_DIM: u32 = 16_384;
const MAX_SVG_DIM: u32 = 8_192;
const PREVIEW_MAX_SIDE: u32 = 900;
const THUMB_MAX_SIDE: u32 = 128;
const A4_SHORT_PT: f32 = 595.0;
const A4_LONG_PT: f32 = 842.0;
const A4_MARGIN_PT: f32 = 24.0;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaDefaultDirs {
    pub image_dir: String,
    pub pdf_dir: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageFileInfo {
    pub path: String,
    pub name: String,
    pub format: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageConvertRequest {
    pub paths: Vec<String>,
    pub target_format: String,
    pub quality: u8,
    pub max_dimension: Option<u32>,
    #[serde(default = "default_true")]
    pub strip_exif: bool,
    pub output_mode: Option<String>,
    pub output_dir: Option<String>,
}

fn default_true() -> bool {
    true
}

fn default_quality() -> u8 {
    88
}

fn default_fit_mode() -> String {
    "original".to_string()
}

fn default_bg_mode() -> String {
    "transparent".to_string()
}

fn default_bg_color() -> String {
    "#ffffff".to_string()
}

fn default_anchor() -> String {
    "center".to_string()
}

fn default_filter() -> String {
    "lanczos3".to_string()
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageProcessOptions {
    pub target_format: String,
    #[serde(default = "default_quality")]
    pub quality: u8,
    #[serde(default)]
    pub rotate: u16,
    #[serde(default)]
    pub flip_h: bool,
    #[serde(default)]
    pub flip_v: bool,
    #[serde(default = "default_fit_mode")]
    pub fit_mode: String,
    pub target_w: Option<u32>,
    pub target_h: Option<u32>,
    pub scale_percent: Option<f32>,
    #[serde(default)]
    pub no_upscale: bool,
    #[serde(default = "default_bg_mode")]
    pub bg_mode: String,
    #[serde(default = "default_bg_color")]
    pub bg_color: String,
    #[serde(default = "default_anchor")]
    pub anchor: String,
    #[serde(default = "default_filter")]
    pub filter: String,
    pub ico_sizes: Option<Vec<u32>>,
    #[serde(default)]
    pub padding_px: u32,
    #[serde(default)]
    pub corner_radius_px: u32,
    #[serde(default)]
    pub target_max_kb: Option<u32>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectedImage {
    pub path: String,
    pub name: String,
    pub format: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: u64,
    pub has_alpha: bool,
    pub thumb_data_url: String,
    pub edge_color: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImagePreviewResult {
    pub preview_data_url: String,
    pub out_width: u32,
    pub out_height: u32,
    pub estimated_bytes: u64,
    pub chosen_quality: Option<u8>,
    pub target_size_exceeded: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyResultInfo {
    pub out_width: u32,
    pub out_height: u32,
    pub estimated_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageConvertItem {
    pub src: String,
    pub dst: String,
    pub before_bytes: u64,
    pub after_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageConvertReport {
    pub converted_count: usize,
    pub failed: Vec<String>,
    pub total_before_bytes: u64,
    pub total_after_bytes: u64,
    pub output_dir: String,
    pub items: Vec<ImageConvertItem>,
    pub target_size_exceeded: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfFileInfo {
    pub path: String,
    pub name: String,
    pub page_count: u32,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImagesToPdfRequest {
    pub paths: Vec<String>,
    pub page_mode: String,
    pub output_dir: Option<String>,
    pub output_name: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfActionResult {
    pub output_dir: String,
    pub files: Vec<String>,
    pub page_count: u32,
    pub total_bytes: u64,
}

fn default_output_dir(app: &AppHandle, subfolder: &str) -> PathBuf {
    let base = app
        .path()
        .download_dir()
        .ok()
        .or_else(|| std::env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join("Downloads")))
        .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join("Downloads")))
        .unwrap_or_else(std::env::temp_dir);
    base.join(subfolder)
}

fn sanitize_stem(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "slate_output".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

fn same_path(a: &Path, b: &Path) -> bool {
    if cfg!(windows) {
        a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())
    } else {
        a == b
    }
}

pub fn unique_output_path(dir: &Path, stem: &str, ext: &str, avoid_src: Option<&Path>) -> PathBuf {
    let safe_stem = sanitize_stem(stem);
    let safe_ext = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    let format_name = |s: &str| {
        if safe_ext.is_empty() {
            s.to_string()
        } else {
            format!("{s}.{safe_ext}")
        }
    };

    let candidate = dir.join(format_name(&safe_stem));
    let conflicts_src = avoid_src.is_some_and(|src| same_path(&candidate, src));
    if !candidate.exists() && !conflicts_src {
        return candidate;
    }

    for idx in 1..=10_000u32 {
        let numbered = dir.join(format_name(&format!("{safe_stem} ({idx})")));
        let src_hit = avoid_src.is_some_and(|src| same_path(&numbered, src));
        if !numbered.exists() && !src_hit {
            return numbered;
        }
    }

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    dir.join(format_name(&format!("{safe_stem} ({stamp})")))
}

fn format_bytes_short(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn notify_media_toast(app: &AppHandle, title: String, subtitle: String) {
    let id = format!("media-tools-{}", TOAST_SEQ.fetch_add(1, Ordering::Relaxed));
    let payload = crate::island::IslandNotificationPayload {
        id,
        kind: "info".to_string(),
        title,
        subtitle,
        urgency: "calm".to_string(),
        duration_ms: 3000,
        sound: "normal".to_string(),
        interactive: false,
        actions: Vec::new(),
        ocr_text: None,
        detected_url: None,
        accent_color: Some("#34d399".to_string()),
    };
    let _ = crate::island::push_notification_internal(app, payload);
}

fn is_supported_image_ext(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| SUPPORTED_IMAGE_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn format_label(fmt: ImageFormat) -> &'static str {
    match fmt {
        ImageFormat::Png => "PNG",
        ImageFormat::Jpeg => "JPG",
        ImageFormat::WebP => "WEBP",
        ImageFormat::Bmp => "BMP",
        ImageFormat::Tiff => "TIFF",
        ImageFormat::Tga => "TGA",
        ImageFormat::Gif => "GIF",
        ImageFormat::Ico => "ICO",
        ImageFormat::Qoi => "QOI",
        _ => "IMG",
    }
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn svg_fontdb() -> &'static Arc<resvg::usvg::fontdb::Database> {
    SVG_FONTDB.get_or_init(|| {
        let mut db = resvg::usvg::fontdb::Database::new();
        db.load_system_fonts();
        Arc::new(db)
    })
}

fn is_svg_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("svg"))
        .unwrap_or(false)
}

fn load_svg_tree(path: &Path) -> Result<resvg::usvg::Tree, String> {
    let data = fs::read(path).map_err(|e| format!("Failed to read SVG {}: {e}", path.display()))?;
    let opt = resvg::usvg::Options {
        resources_dir: fs::canonicalize(path)
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf)),
        fontdb: svg_fontdb().clone(),
        ..resvg::usvg::Options::default()
    };
    resvg::usvg::Tree::from_data(&data, &opt)
        .map_err(|e| format!("Failed to parse SVG {}: {e}", path.display()))
}

fn rasterize_svg_tree(
    tree: &resvg::usvg::Tree,
    target_w: u32,
    target_h: u32,
) -> Result<DynamicImage, String> {
    let w = target_w.clamp(1, MAX_SVG_DIM);
    let h = target_h.clamp(1, MAX_SVG_DIM);
    let mut pixmap = resvg::tiny_skia::Pixmap::new(w, h)
        .ok_or_else(|| "Failed to allocate SVG raster buffer".to_string())?;
    let sz = tree.size();
    let sx = w as f32 / sz.width().max(1.0);
    let sy = h as f32 / sz.height().max(1.0);
    resvg::render(
        tree,
        resvg::tiny_skia::Transform::from_scale(sx, sy),
        &mut pixmap.as_mut(),
    );
    let mut straight = Vec::with_capacity((w as usize) * (h as usize) * 4);
    for px in pixmap.pixels() {
        let c = px.demultiply();
        straight.push(c.red());
        straight.push(c.green());
        straight.push(c.blue());
        straight.push(c.alpha());
    }
    let rgba = RgbaImage::from_raw(w, h, straight)
        .ok_or_else(|| "Failed to build RGBA image from SVG".to_string())?;
    Ok(DynamicImage::ImageRgba8(rgba))
}

fn compute_svg_raster_size(
    intrinsic_w: u32,
    intrinsic_h: u32,
    opts: &ImageProcessOptions,
) -> (u32, u32) {
    let iw = intrinsic_w.max(1) as f32;
    let ih = intrinsic_h.max(1) as f32;
    let swapped = matches!(opts.rotate % 360, 90 | 270);
    let (eff_w, eff_h) = if swapped { (ih, iw) } else { (iw, ih) };

    let norm_fmt = normalize_target_format(&opts.target_format).unwrap_or("png");
    let fit = opts.fit_mode.trim().to_ascii_lowercase();

    let (desired_w, desired_h) = if norm_fmt == "ico" && fit == "original" {
        let max_ico = *resolve_ico_sizes(opts.ico_sizes.as_deref())
            .last()
            .unwrap_or(&256) as f32;
        let scale = max_ico / eff_w.max(eff_h);
        ((eff_w * scale).round(), (eff_h * scale).round())
    } else if fit == "resize" {
        if let Some(pct) = opts.scale_percent.filter(|p| p.is_finite() && *p > 0.0) {
            let scale = (pct / 100.0).min(if opts.no_upscale { 1.0 } else { 100.0 });
            ((eff_w * scale).round(), (eff_h * scale).round())
        } else {
            let scale = match (opts.target_w.filter(|v| *v > 0), opts.target_h.filter(|v| *v > 0)) {
                (Some(tw), Some(th)) => (tw as f32 / eff_w).min(th as f32 / eff_h),
                (Some(tw), None) => tw as f32 / eff_w,
                (None, Some(th)) => th as f32 / eff_h,
                (None, None) => 1.0,
            };
            let s = if opts.no_upscale { scale.min(1.0) } else { scale };
            ((eff_w * s).round(), (eff_h * s).round())
        }
    } else if matches!(fit.as_str(), "contain" | "cover" | "stretch") {
        let tw = opts.target_w.filter(|v| *v > 0).unwrap_or(eff_w.round() as u32) as f32;
        let th = opts.target_h.filter(|v| *v > 0).unwrap_or(eff_h.round() as u32) as f32;
        if fit == "cover" {
            let scale = (tw / eff_w).max(th / eff_h);
            ((eff_w * scale).ceil(), (eff_h * scale).ceil())
        } else if fit == "contain" {
            let scale = (tw / eff_w).min(th / eff_h);
            let s = if opts.no_upscale { scale.min(1.0) } else { scale };
            ((eff_w * s).round(), (eff_h * s).round())
        } else {
            (tw, th)
        }
    } else {
        (eff_w, eff_h)
    };

    let (rw, rh) = if swapped { (desired_h, desired_w) } else { (desired_w, desired_h) };
    let clamped_w = rw.max(1.0).round() as u32;
    let clamped_h = rh.max(1.0).round() as u32;
    if clamped_w > MAX_SVG_DIM || clamped_h > MAX_SVG_DIM {
        let k = (MAX_SVG_DIM as f32 / clamped_w.max(clamped_h) as f32).min(1.0);
        (
            ((clamped_w as f32 * k).round() as u32).clamp(1, MAX_SVG_DIM),
            ((clamped_h as f32 * k).round() as u32).clamp(1, MAX_SVG_DIM),
        )
    } else {
        (clamped_w.clamp(1, MAX_SVG_DIM), clamped_h.clamp(1, MAX_SVG_DIM))
    }
}

fn decode_image_with_orientation(path: &Path) -> Result<DynamicImage, String> {
    if is_svg_path(path) {
        let tree = load_svg_tree(path)?;
        let sz = tree.size();
        return rasterize_svg_tree(
            &tree,
            sz.width().round().max(1.0) as u32,
            sz.height().round().max(1.0) as u32,
        );
    }

    if let Ok(reader) = ImageReader::open(path)
        && let Ok(guessed) = reader.with_guessed_format()
        && let Ok(mut decoder) = guessed.into_decoder()
    {
        let orientation = decoder.orientation().ok();
        if let Ok(mut img) = DynamicImage::from_decoder(decoder) {
            if let Some(orient) = orientation {
                img.apply_orientation(orient);
            }
            return Ok(img);
        }
    }

    ImageReader::open(path)
        .map_err(|e| format!("Failed to open image {}: {e}", path.display()))?
        .with_guessed_format()
        .map_err(|e| format!("Failed to detect format {}: {e}", path.display()))?
        .decode()
        .map_err(|e| format!("Failed to decode image {}: {e}", path.display()))
}

fn decode_image_for_options(path: &Path, opts: &ImageProcessOptions) -> Result<DynamicImage, String> {
    if is_svg_path(path) {
        let tree = load_svg_tree(path)?;
        let sz = tree.size();
        let (rw, rh) = compute_svg_raster_size(
            sz.width().round().max(1.0) as u32,
            sz.height().round().max(1.0) as u32,
            opts,
        );
        return rasterize_svg_tree(&tree, rw, rh);
    }
    decode_image_with_orientation(path)
}

fn normalize_target_format(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "png" => Ok("png"),
        "jpg" | "jpeg" => Ok("jpg"),
        "webp" => Ok("webp"),
        "ico" => Ok("ico"),
        "bmp" => Ok("bmp"),
        "tif" | "tiff" => Ok("tiff"),
        "tga" => Ok("tga"),
        "gif" => Ok("gif"),
        "qoi" => Ok("qoi"),
        other => Err(format!("Unsupported target format: {other}")),
    }
}

fn format_supports_alpha(norm_fmt: &str) -> bool {
    !matches!(norm_fmt, "jpg" | "bmp")
}

fn parse_hex_rgb(raw: &str) -> [u8; 3] {
    let s = raw.trim().trim_start_matches('#');
    if s.len() == 6
        && let (Ok(r), Ok(g), Ok(b)) = (
            u8::from_str_radix(&s[0..2], 16),
            u8::from_str_radix(&s[2..4], 16),
            u8::from_str_radix(&s[4..6], 16),
        )
    {
        return [r, g, b];
    }
    if s.len() == 3 {
        let chars: Vec<char> = s.chars().collect();
        if let (Some(r), Some(g), Some(b)) = (
            chars[0].to_digit(16),
            chars[1].to_digit(16),
            chars[2].to_digit(16),
        ) {
            return [(r * 17) as u8, (g * 17) as u8, (b * 17) as u8];
        }
    }
    [255, 255, 255]
}

fn resolve_anchor_factors(anchor: &str) -> (f32, f32) {
    match anchor.trim().to_ascii_lowercase().as_str() {
        "top-left" => (0.0, 0.0),
        "top-center" => (0.5, 0.0),
        "top-right" => (1.0, 0.0),
        "center-left" => (0.0, 0.5),
        "center-right" => (1.0, 0.5),
        "bottom-left" => (0.0, 1.0),
        "bottom-center" => (0.5, 1.0),
        "bottom-right" => (1.0, 1.0),
        _ => (0.5, 0.5),
    }
}

fn resolve_ico_sizes(raw: Option<&[u32]>) -> Vec<u32> {
    let mut sizes: Vec<u32> = raw
        .map(|slice| {
            slice
                .iter()
                .copied()
                .filter(|s| (1..=256).contains(s))
                .collect()
        })
        .unwrap_or_default();
    if sizes.is_empty() {
        return DEFAULT_ICO_SIZES.to_vec();
    }
    sizes.sort_unstable();
    sizes.dedup();
    sizes
}

fn composite_rgba_on_color(img: &DynamicImage, bg: [u8; 3]) -> RgbImage {
    if !img.color().has_alpha() {
        return img.to_rgb8();
    }
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut rgb = RgbImage::new(w, h);
    let [br, bg_g, bb] = [bg[0] as f32, bg[1] as f32, bg[2] as f32];
    for (x, y, px) in rgba.enumerate_pixels() {
        let [r, g, b, a] = px.0;
        let af = a as f32 / 255.0;
        let out_r = (r as f32 * af + br * (1.0 - af)).round().clamp(0.0, 255.0) as u8;
        let out_g = (g as f32 * af + bg_g * (1.0 - af)).round().clamp(0.0, 255.0) as u8;
        let out_b = (b as f32 * af + bb * (1.0 - af)).round().clamp(0.0, 255.0) as u8;
        rgb.put_pixel(x, y, Rgb([out_r, out_g, out_b]));
    }
    rgb
}

fn composite_rgba_on_white(img: &DynamicImage) -> RgbImage {
    composite_rgba_on_color(img, [255, 255, 255])
}

fn resolve_resize_filter(raw: &str) -> ResizeFilter {
    if raw.trim().eq_ignore_ascii_case("nearest") {
        ResizeFilter::Nearest
    } else {
        ResizeFilter::Lanczos3
    }
}

#[cfg(test)]
pub(crate) fn process_dynamic_image(
    img: DynamicImage,
    opts: &ImageProcessOptions,
) -> Result<DynamicImage, String> {
    process_decoded_image(img, opts, false)
}

fn compute_edge_color(img: &DynamicImage) -> Option<String> {
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    if w == 0 || h == 0 {
        return None;
    }
    let band = (w.min(h) / 16).clamp(1, 6);
    let step_x = (w / 64).max(1);
    let step_y = (h / 64).max(1);
    let mut sum_r = 0u64;
    let mut sum_g = 0u64;
    let mut sum_b = 0u64;
    let mut count = 0u64;

    let mut sample = |x: u32, y: u32| {
        let px = rgba.get_pixel(x, y).0;
        if px[3] >= 128 {
            sum_r += px[0] as u64;
            sum_g += px[1] as u64;
            sum_b += px[2] as u64;
            count += 1;
        }
    };

    for y in 0..band.min(h) {
        let mut x = 0;
        while x < w {
            sample(x, y);
            x += step_x;
        }
    }
    for y in h.saturating_sub(band)..h {
        let mut x = 0;
        while x < w {
            sample(x, y);
            x += step_x;
        }
    }
    for x in 0..band.min(w) {
        let mut y = band;
        while y + band < h {
            sample(x, y);
            y += step_y;
        }
    }
    for x in w.saturating_sub(band)..w {
        let mut y = band;
        while y + band < h {
            sample(x, y);
            y += step_y;
        }
    }
    if count == 0 {
        return None;
    }
    let r = (sum_r / count) as u8;
    let g = (sum_g / count) as u8;
    let b = (sum_b / count) as u8;
    Some(format!("#{r:02x}{g:02x}{b:02x}"))
}

fn apply_rounded_corners(rgba: &mut RgbaImage, radius: u32) {
    if radius == 0 {
        return;
    }
    let (w, h) = rgba.dimensions();
    if w == 0 || h == 0 {
        return;
    }
    let r = (radius as f32).min(w as f32 * 0.5).min(h as f32 * 0.5);
    let r_ceil = (r.ceil() as u32).min(w).min(h);

    for ly in 0..r_ceil {
        for lx in 0..r_ceil {
            let px = lx as f32 + 0.5;
            let py = ly as f32 + 0.5;
            let dx = r - px;
            let dy = r - py;
            if dx <= 0.0 || dy <= 0.0 {
                continue;
            }
            let dist = (dx * dx + dy * dy).sqrt() - r;
            let cov = (0.5 - dist).clamp(0.0, 1.0);
            if cov >= 1.0 {
                continue;
            }
            for (x, y) in [
                (lx, ly),
                (w - 1 - lx, ly),
                (lx, h - 1 - ly),
                (w - 1 - lx, h - 1 - ly),
            ] {
                let p = rgba.get_pixel_mut(x, y);
                p.0[3] = ((p.0[3] as f32) * cov).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
}

fn build_blur_canvas(src: &DynamicImage, tw: u32, th: u32) -> RgbaImage {
    let sw = src.width().max(1);
    let sh = src.height().max(1);
    let thumb_scale = (80.0 / sw.max(sh) as f32).min(1.0);
    let bw = ((sw as f32 * thumb_scale).round() as u32).clamp(1, 80);
    let bh = ((sh as f32 * thumb_scale).round() as u32).clamp(1, 80);
    let small = src.resize_exact(bw, bh, ResizeFilter::Triangle);
    let blurred = imageops::blur(&small.to_rgba8(), 4.5);
    let cover_scale = (tw as f32 / bw as f32).max(th as f32 / bh as f32);
    let cw = ((bw as f32 * cover_scale).ceil() as u32).clamp(tw, MAX_IMAGE_DIM);
    let ch = ((bh as f32 * cover_scale).ceil() as u32).clamp(th, MAX_IMAGE_DIM);
    let scaled = DynamicImage::ImageRgba8(blurred).resize_exact(cw, ch, ResizeFilter::Triangle);
    let cx = scaled.width().saturating_sub(tw) / 2;
    let cy = scaled.height().saturating_sub(th) / 2;
    let mut canvas = scaled.crop_imm(cx, cy, tw, th).to_rgba8();
    // Apply subtle ~12% darkening veil and force full opacity so no transparent holes remain.
    for px in canvas.pixels_mut() {
        px.0[0] = ((px.0[0] as f32) * 0.88).round().clamp(0.0, 255.0) as u8;
        px.0[1] = ((px.0[1] as f32) * 0.88).round().clamp(0.0, 255.0) as u8;
        px.0[2] = ((px.0[2] as f32) * 0.88).round().clamp(0.0, 255.0) as u8;
        px.0[3] = 255;
    }
    canvas
}

fn make_canvas_bg(
    src_for_blur: &DynamicImage,
    cw: u32,
    ch: u32,
    opts: &ImageProcessOptions,
    norm_fmt: &str,
) -> RgbaImage {
    let mode = opts.bg_mode.trim().to_ascii_lowercase();
    if mode == "blur" {
        build_blur_canvas(src_for_blur, cw, ch)
    } else if mode == "transparent" && format_supports_alpha(norm_fmt) {
        RgbaImage::from_pixel(cw, ch, Rgba([0, 0, 0, 0]))
    } else {
        let [r, g, b] = parse_hex_rgb(&opts.bg_color);
        RgbaImage::from_pixel(cw, ch, Rgba([r, g, b, 255]))
    }
}

fn process_decoded_image(
    mut img: DynamicImage,
    opts: &ImageProcessOptions,
    already_scaled: bool,
) -> Result<DynamicImage, String> {
    let norm_fmt = normalize_target_format(&opts.target_format)?;

    // 1. Transforms strictly before resize
    img = match opts.rotate % 360 {
        90 => img.rotate90(),
        180 => img.rotate180(),
        270 => img.rotate270(),
        _ => img,
    };
    if opts.flip_h {
        img = img.fliph();
    }
    if opts.flip_v {
        img = img.flipv();
    }

    let filter = resolve_resize_filter(&opts.filter);
    let sw = img.width().max(1);
    let sh = img.height().max(1);
    let mode = opts.fit_mode.trim().to_ascii_lowercase();
    let pad = opts.padding_px.min(200);
    let rad = opts.corner_radius_px.min(200);

    let out = match mode.as_str() {
        "resize" if !already_scaled => {
            let scale = if let Some(pct) = opts.scale_percent.filter(|p| p.is_finite() && *p > 0.0) {
                pct / 100.0
            } else {
                match (opts.target_w.filter(|v| *v > 0), opts.target_h.filter(|v| *v > 0)) {
                    (Some(tw), Some(th)) => (tw as f32 / sw as f32).min(th as f32 / sh as f32),
                    (Some(tw), None) => tw as f32 / sw as f32,
                    (None, Some(th)) => th as f32 / sh as f32,
                    (None, None) => 1.0,
                }
            };
            let eff_scale = if opts.no_upscale { scale.min(1.0) } else { scale };
            let nw = ((sw as f32 * eff_scale).round() as u32).clamp(1, MAX_IMAGE_DIM);
            let nh = ((sh as f32 * eff_scale).round() as u32).clamp(1, MAX_IMAGE_DIM);
            if nw == sw && nh == sh {
                img
            } else {
                img.resize_exact(nw, nh, filter)
            }
        }
        "contain" => {
            let tw = opts.target_w.filter(|v| *v > 0).unwrap_or(sw).clamp(1, MAX_IMAGE_DIM);
            let th = opts.target_h.filter(|v| *v > 0).unwrap_or(sh).clamp(1, MAX_IMAGE_DIM);
            let eff_pad = pad.min(tw.saturating_sub(1) / 2).min(th.saturating_sub(1) / 2);
            let inner_w = tw.saturating_sub(eff_pad * 2).max(1);
            let inner_h = th.saturating_sub(eff_pad * 2).max(1);
            let scale = (inner_w as f32 / sw as f32).min(inner_h as f32 / sh as f32);
            let eff_scale = if opts.no_upscale { scale.min(1.0) } else { scale };
            let dw = ((sw as f32 * eff_scale).round() as u32).clamp(1, inner_w);
            let dh = ((sh as f32 * eff_scale).round() as u32).clamp(1, inner_h);
            let mut fg = if dw == sw && dh == sh {
                img.to_rgba8()
            } else {
                img.resize_exact(dw, dh, filter).to_rgba8()
            };
            apply_rounded_corners(&mut fg, rad);
            let mut canvas = make_canvas_bg(&img, tw, th, opts, norm_fmt);
            let dx = ((tw - dw) / 2) as i64;
            let dy = ((th - dh) / 2) as i64;
            imageops::overlay(&mut canvas, &fg, dx, dy);
            return Ok(DynamicImage::ImageRgba8(canvas));
        }
        "cover" => {
            let tw = opts.target_w.filter(|v| *v > 0).unwrap_or(sw).clamp(1, MAX_IMAGE_DIM);
            let th = opts.target_h.filter(|v| *v > 0).unwrap_or(sh).clamp(1, MAX_IMAGE_DIM);
            let scale = (tw as f32 / sw as f32).max(th as f32 / sh as f32);
            let dw = ((sw as f32 * scale).ceil() as u32).clamp(tw, MAX_IMAGE_DIM);
            let dh = ((sh as f32 * scale).ceil() as u32).clamp(th, MAX_IMAGE_DIM);
            let scaled = if dw == sw && dh == sh {
                img
            } else {
                img.resize_exact(dw, dh, filter)
            };
            let (ax, ay) = resolve_anchor_factors(&opts.anchor);
            let max_cx = scaled.width().saturating_sub(tw);
            let max_cy = scaled.height().saturating_sub(th);
            let cx = (max_cx as f32 * ax).round() as u32;
            let cy = (max_cy as f32 * ay).round() as u32;
            scaled.crop_imm(cx, cy, tw, th)
        }
        "stretch" => {
            let tw = opts.target_w.filter(|v| *v > 0).unwrap_or(sw).clamp(1, MAX_IMAGE_DIM);
            let th = opts.target_h.filter(|v| *v > 0).unwrap_or(sh).clamp(1, MAX_IMAGE_DIM);
            if tw == sw && th == sh {
                img
            } else {
                img.resize_exact(tw, th, filter)
            }
        }
        _ => img,
    };

    if rad == 0 && pad == 0 {
        return Ok(out);
    }

    let mut fg = out.to_rgba8();
    apply_rounded_corners(&mut fg, rad);
    if pad == 0 {
        return Ok(DynamicImage::ImageRgba8(fg));
    }
    let cw = fg.width().saturating_add(pad * 2).min(MAX_IMAGE_DIM);
    let ch = fg.height().saturating_add(pad * 2).min(MAX_IMAGE_DIM);
    let bg_src = DynamicImage::ImageRgba8(fg.clone());
    let mut canvas = make_canvas_bg(&bg_src, cw, ch, opts, norm_fmt);
    let dx = (cw.saturating_sub(fg.width()) / 2) as i64;
    let dy = (ch.saturating_sub(fg.height()) / 2) as i64;
    imageops::overlay(&mut canvas, &fg, dx, dy);
    Ok(DynamicImage::ImageRgba8(canvas))
}

fn encode_png_bytes(img: &DynamicImage, compression: CompressionType) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let enc = PngEncoder::new_with_quality(&mut buf, compression, FilterType::Adaptive);
    if img.color().has_alpha() {
        let rgba = img.to_rgba8();
        enc.write_image(rgba.as_raw(), rgba.width(), rgba.height(), ColorType::Rgba8.into())
            .map_err(|e| format!("PNG encode failed: {e}"))?;
    } else {
        let rgb = img.to_rgb8();
        enc.write_image(rgb.as_raw(), rgb.width(), rgb.height(), ColorType::Rgb8.into())
            .map_err(|e| format!("PNG encode failed: {e}"))?;
    }
    Ok(buf)
}

fn encode_jpeg_bytes(rgb: &RgbImage, quality: u8) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let mut enc = JpegEncoder::new_with_quality(&mut buf, quality.clamp(1, 100));
    enc.encode_image(rgb)
        .map_err(|e| format!("JPEG encode failed: {e}"))?;
    Ok(buf)
}

fn build_ico_frame_image(img: &DynamicImage, size: u32, filter: ResizeFilter) -> RgbaImage {
    let sz = size.clamp(1, 256);
    let sw = img.width().max(1);
    let sh = img.height().max(1);
    let scale = (sz as f32 / sw as f32).min(sz as f32 / sh as f32);
    let dw = ((sw as f32 * scale).round() as u32).clamp(1, sz);
    let dh = ((sh as f32 * scale).round() as u32).clamp(1, sz);
    let resized = if dw == sw && dh == sh {
        img.to_rgba8()
    } else {
        img.resize_exact(dw, dh, filter).to_rgba8()
    };
    let mut canvas = RgbaImage::from_pixel(sz, sz, Rgba([0, 0, 0, 0]));
    let dx = ((sz - dw) / 2) as i64;
    let dy = ((sz - dh) / 2) as i64;
    imageops::overlay(&mut canvas, &resized, dx, dy);
    canvas
}

struct EncodedImageMeta {
    ext: &'static str,
    bytes: Vec<u8>,
    chosen_quality: Option<u8>,
    target_size_exceeded: bool,
}

fn encode_jpeg_within_limit(rgb: &RgbImage, max_bytes: usize) -> Result<(Vec<u8>, u8, bool), String> {
    let mut lo: i32 = 1;
    let mut hi: i32 = 98;
    let mut best: Option<(Vec<u8>, u8)> = None;
    for _ in 0..7 {
        if lo > hi {
            break;
        }
        let mid = ((lo + hi) / 2) as u8;
        let bytes = encode_jpeg_bytes(rgb, mid)?;
        if bytes.len() <= max_bytes {
            best = Some((bytes, mid));
            lo = mid as i32 + 1;
        } else {
            hi = mid as i32 - 1;
        }
    }
    if let Some((bytes, q)) = best {
        Ok((bytes, q, false))
    } else {
        let min_bytes = encode_jpeg_bytes(rgb, 1)?;
        Ok((min_bytes, 1, true))
    }
}

fn encode_image_with_options_meta(
    img: &DynamicImage,
    opts: &ImageProcessOptions,
) -> Result<EncodedImageMeta, String> {
    let norm_fmt = normalize_target_format(&opts.target_format)?;
    let opaque_bg = if opts.bg_mode.trim().eq_ignore_ascii_case("color") {
        parse_hex_rgb(&opts.bg_color)
    } else {
        [255, 255, 255]
    };

    let mut chosen_quality: Option<u8> = None;
    let mut target_size_exceeded = false;

    let bytes = match norm_fmt {
        "jpg" => {
            let rgb = composite_rgba_on_color(img, opaque_bg);
            if let Some(limit_kb) = opts.target_max_kb.filter(|v| *v > 0) {
                let (buf, q, exceeded) =
                    encode_jpeg_within_limit(&rgb, (limit_kb as usize).saturating_mul(1024))?;
                chosen_quality = Some(q);
                target_size_exceeded = exceeded;
                buf
            } else {
                let q = opts.quality.clamp(1, 100);
                chosen_quality = Some(q);
                encode_jpeg_bytes(&rgb, q)?
            }
        }
        "bmp" => {
            let rgb = composite_rgba_on_color(img, opaque_bg);
            let mut buf = Vec::new();
            DynamicImage::ImageRgb8(rgb)
                .write_to(&mut Cursor::new(&mut buf), ImageFormat::Bmp)
                .map_err(|e| format!("BMP encode failed: {e}"))?;
            buf
        }
        "png" => {
            let compression = if opts.quality <= 75 {
                CompressionType::Best
            } else {
                CompressionType::Default
            };
            encode_png_bytes(img, compression)?
        }
        "webp" => {
            let out_img = if img.color().has_alpha() {
                img.clone()
            } else {
                DynamicImage::ImageRgb8(img.to_rgb8())
            };
            let mut buf = Vec::new();
            out_img
                .write_to(&mut Cursor::new(&mut buf), ImageFormat::WebP)
                .map_err(|e| format!("WebP encode failed: {e}"))?;
            buf
        }
        "tiff" => {
            let out_img = if img.color().has_alpha() {
                DynamicImage::ImageRgba8(img.to_rgba8())
            } else {
                DynamicImage::ImageRgb8(img.to_rgb8())
            };
            let mut buf = Vec::new();
            out_img
                .write_to(&mut Cursor::new(&mut buf), ImageFormat::Tiff)
                .map_err(|e| format!("TIFF encode failed: {e}"))?;
            buf
        }
        "tga" => {
            let out_img = if img.color().has_alpha() {
                DynamicImage::ImageRgba8(img.to_rgba8())
            } else {
                DynamicImage::ImageRgb8(img.to_rgb8())
            };
            let mut buf = Vec::new();
            out_img
                .write_to(&mut Cursor::new(&mut buf), ImageFormat::Tga)
                .map_err(|e| format!("TGA encode failed: {e}"))?;
            buf
        }
        "gif" => {
            let mut buf = Vec::new();
            DynamicImage::ImageRgba8(img.to_rgba8())
                .write_to(&mut Cursor::new(&mut buf), ImageFormat::Gif)
                .map_err(|e| format!("GIF encode failed: {e}"))?;
            buf
        }
        "qoi" => {
            let out_img = if img.color().has_alpha() {
                DynamicImage::ImageRgba8(img.to_rgba8())
            } else {
                DynamicImage::ImageRgb8(img.to_rgb8())
            };
            let mut buf = Vec::new();
            out_img
                .write_to(&mut Cursor::new(&mut buf), ImageFormat::Qoi)
                .map_err(|e| format!("QOI encode failed: {e}"))?;
            buf
        }
        "ico" => {
            let filter = resolve_resize_filter(&opts.filter);
            let sizes = resolve_ico_sizes(opts.ico_sizes.as_deref());
            let mut frames = Vec::with_capacity(sizes.len());
            for sz in sizes {
                let frame_img = build_ico_frame_image(img, sz, filter);
                let frame = IcoFrame::as_png(
                    frame_img.as_raw(),
                    sz,
                    sz,
                    ExtendedColorType::Rgba8,
                )
                .map_err(|e| format!("ICO frame encode failed: {e}"))?;
                frames.push(frame);
            }
            let mut buf = Vec::new();
            IcoEncoder::new(&mut buf)
                .encode_images(&frames)
                .map_err(|e| format!("ICO encode failed: {e}"))?;
            buf
        }
        other => return Err(format!("Unsupported target format: {other}")),
    };

    Ok(EncodedImageMeta {
        ext: norm_fmt,
        bytes,
        chosen_quality,
        target_size_exceeded,
    })
}

fn sanitize_suffix(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();
    cleaned.trim().chars().take(48).collect()
}

#[cfg(test)]
pub(crate) fn convert_image_with_options(
    src: &Path,
    dst_dir: &Path,
    opts: &ImageProcessOptions,
    suffix: &str,
) -> Result<(PathBuf, u64, u64), String> {
    let (dst, before, after, _) = convert_image_with_options_meta(src, dst_dir, opts, suffix)?;
    Ok((dst, before, after))
}

fn convert_image_with_options_meta(
    src: &Path,
    dst_dir: &Path,
    opts: &ImageProcessOptions,
    suffix: &str,
) -> Result<(PathBuf, u64, u64, bool), String> {
    let before_bytes = fs::metadata(src)
        .map_err(|e| format!("Cannot read metadata for {}: {e}", src.display()))?
        .len();
    let is_svg = is_svg_path(src);
    let img = decode_image_for_options(src, opts)?;
    let processed = process_decoded_image(img, opts, is_svg)?;
    let encoded = encode_image_with_options_meta(&processed, opts)?;

    fs::create_dir_all(dst_dir).map_err(|e| format!("Failed to create output folder: {e}"))?;
    let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("image");
    let safe_suffix = sanitize_suffix(suffix);
    let out_stem = if safe_suffix.is_empty() {
        stem.to_string()
    } else {
        format!("{stem}{safe_suffix}")
    };
    let dst = unique_output_path(dst_dir, &out_stem, encoded.ext, Some(src));
    fs::write(&dst, &encoded.bytes)
        .map_err(|e| format!("Failed to write {}: {e}", dst.display()))?;
    Ok((
        dst,
        before_bytes,
        encoded.bytes.len() as u64,
        encoded.target_size_exceeded,
    ))
}

fn inspect_single_image(path: &Path) -> Option<InspectedImage> {
    if !path.is_file() || !is_supported_image_ext(path) {
        return None;
    }
    let meta = fs::metadata(path).ok()?;
    let (img, format, width, height) = if is_svg_path(path) {
        let tree = load_svg_tree(path).ok()?;
        let sz = tree.size();
        let w = sz.width().round().max(1.0) as u32;
        let h = sz.height().round().max(1.0) as u32;
        let scale = (THUMB_MAX_SIDE as f32 / w.max(h) as f32).min(1.0);
        let tw = ((w as f32 * scale).round() as u32).clamp(1, THUMB_MAX_SIDE);
        let th = ((h as f32 * scale).round() as u32).clamp(1, THUMB_MAX_SIDE);
        let thumb_img = rasterize_svg_tree(&tree, tw, th).ok()?;
        (thumb_img, "SVG".to_string(), w, h)
    } else {
        let fmt = ImageReader::open(path)
            .ok()
            .and_then(|r| r.with_guessed_format().ok())
            .and_then(|r| r.format())
            .map(format_label)
            .unwrap_or("IMG")
            .to_string();
        let full = decode_image_with_orientation(path).ok()?;
        let (w, h) = (full.width(), full.height());
        (full, fmt, w, h)
    };

    let has_alpha = img.color().has_alpha();
    let edge_color = compute_edge_color(&img);
    let thumb = if img.width() > THUMB_MAX_SIDE || img.height() > THUMB_MAX_SIDE {
        img.thumbnail(THUMB_MAX_SIDE, THUMB_MAX_SIDE)
    } else {
        img
    };
    let thumb_bytes = encode_png_bytes(&thumb, CompressionType::Fast).ok()?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("image")
        .to_string();

    Some(InspectedImage {
        path: path.to_string_lossy().into_owned(),
        name,
        format,
        width,
        height,
        size_bytes: meta.len(),
        has_alpha,
        thumb_data_url: format!("data:image/png;base64,{}", encode_base64(&thumb_bytes)),
        edge_color,
    })
}

fn convert_single_image(
    src: &Path,
    dst_dir: &Path,
    target_format: &str,
    quality: u8,
    max_dimension: Option<u32>,
    _strip_exif: bool,
) -> Result<(PathBuf, u64, u64), String> {
    let before_bytes = fs::metadata(src)
        .map_err(|e| format!("Cannot read metadata for {}: {e}", src.display()))?
        .len();

    let mut img = decode_image_with_orientation(src)?;
    if let Some(max_dim) = max_dimension
        && max_dim > 0
        && (img.width() > max_dim || img.height() > max_dim)
    {
        img = img.resize(max_dim, max_dim, ResizeFilter::Lanczos3);
    }

    // shortcut: image crate encoders always strip EXIF; preserving EXIF when strip_exif=false requires an EXIF writer crate
    let (ext, bytes) = match target_format {
        "jpg" | "jpeg" => {
            let rgb = composite_rgba_on_white(&img);
            ("jpg", encode_jpeg_bytes(&rgb, quality)?)
        }
        "webp" => {
            let out_img = if img.color().has_alpha() {
                img
            } else {
                DynamicImage::ImageRgb8(img.to_rgb8())
            };
            let mut buf = Vec::new();
            out_img
                .write_to(&mut Cursor::new(&mut buf), ImageFormat::WebP)
                .map_err(|e| format!("WebP encode failed: {e}"))?;
            ("webp", buf)
        }
        "png" => {
            let mut buf = Vec::new();
            let compression = if quality <= 75 {
                CompressionType::Best
            } else {
                CompressionType::Default
            };
            let enc = PngEncoder::new_with_quality(&mut buf, compression, FilterType::Adaptive);
            if img.color().has_alpha() {
                let rgba = img.to_rgba8();
                enc.write_image(rgba.as_raw(), rgba.width(), rgba.height(), ColorType::Rgba8.into())
                    .map_err(|e| format!("PNG encode failed: {e}"))?;
            } else {
                let rgb = img.to_rgb8();
                enc.write_image(rgb.as_raw(), rgb.width(), rgb.height(), ColorType::Rgb8.into())
                    .map_err(|e| format!("PNG encode failed: {e}"))?;
            }
            ("png", buf)
        }
        other => return Err(format!("Unsupported target format: {other}")),
    };

    fs::create_dir_all(dst_dir).map_err(|e| format!("Failed to create output folder: {e}"))?;
    let stem = src
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("image");
    let dst = unique_output_path(dst_dir, stem, ext, Some(src));
    fs::write(&dst, &bytes).map_err(|e| format!("Failed to write {}: {e}", dst.display()))?;
    let after_bytes = bytes.len() as u64;
    Ok((dst, before_bytes, after_bytes))
}

pub fn parse_page_ranges(expr: &str, max_page: u32) -> Result<Vec<u32>, String> {
    if max_page == 0 {
        return Err("Document has no pages".to_string());
    }
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return Err("Page range is empty".to_string());
    }

    let mut result = Vec::new();
    let mut seen = HashSet::new();

    for part in trimmed.split(',') {
        let token = part.trim();
        if token.is_empty() {
            continue;
        }
        if let Some((start_s, end_s)) = token.split_once('-') {
            if end_s.contains('-') {
                return Err(format!("Invalid page range: '{token}'"));
            }
            let start = start_s
                .trim()
                .parse::<u32>()
                .map_err(|_| format!("Invalid page number in range: '{token}'"))?;
            let end = end_s
                .trim()
                .parse::<u32>()
                .map_err(|_| format!("Invalid page number in range: '{token}'"))?;
            if start == 0 || end == 0 || start > end {
                return Err(format!("Invalid page range bounds: '{token}'"));
            }
            if end > max_page {
                return Err(format!("Page {end} exceeds total page count ({max_page})"));
            }
            for p in start..=end {
                if seen.insert(p) {
                    result.push(p);
                }
            }
        } else {
            let p = token
                .parse::<u32>()
                .map_err(|_| format!("Invalid page number: '{token}'"))?;
            if p == 0 {
                return Err("Page numbers start at 1".to_string());
            }
            if p > max_page {
                return Err(format!("Page {p} exceeds total page count ({max_page})"));
            }
            if seen.insert(p) {
                result.push(p);
            }
        }
    }

    if result.is_empty() {
        return Err("Page range is empty".to_string());
    }
    Ok(result)
}

fn propagate_inherited_page_attrs(doc: &mut Document, page_id: ObjectId) {
    let inherited_keys = [b"MediaBox".as_slice(), b"CropBox", b"Resources", b"Rotate"];
    let mut found: Vec<(Vec<u8>, Object)> = Vec::new();
    let mut existing = HashSet::new();

    if let Ok(page_dict) = doc.get_dictionary(page_id) {
        for key in inherited_keys {
            if page_dict.has(key) {
                existing.insert(key.to_vec());
            }
        }
    } else {
        return;
    }

    let mut visited = HashSet::new();
    let mut current = doc
        .get_dictionary(page_id)
        .ok()
        .and_then(|d| d.get(b"Parent").ok())
        .and_then(|o| o.as_reference().ok());

    while let Some(parent_id) = current {
        if !visited.insert(parent_id) || existing.len() + found.len() >= inherited_keys.len() {
            break;
        }
        let Ok(dict) = doc.get_dictionary(parent_id) else {
            break;
        };
        for key in inherited_keys {
            if !existing.contains(key)
                && !found.iter().any(|(k, _)| k.as_slice() == key)
                && let Ok(val) = dict.get(key)
            {
                found.push((key.to_vec(), val.clone()));
            }
        }
        current = dict
            .get(b"Parent")
            .ok()
            .and_then(|o| o.as_reference().ok());
    }

    if !found.is_empty()
        && let Ok(Object::Dictionary(dict)) = doc.get_object_mut(page_id)
    {
        for (k, v) in found {
            dict.set(k, v);
        }
    }
}

pub(crate) fn build_pdf_from_images(
    paths: &[PathBuf],
    page_mode: &str,
    output_path: &Path,
) -> Result<u32, String> {
    if paths.is_empty() {
        return Err("No images selected".to_string());
    }

    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let mut page_ids = Vec::with_capacity(paths.len());
    let use_original = page_mode.eq_ignore_ascii_case("original");

    for path in paths {
        let img = decode_image_with_orientation(path)?;
        let rgb = composite_rgba_on_white(&img);
        let (w_px, h_px) = rgb.dimensions();
        if w_px == 0 || h_px == 0 {
            return Err(format!("Empty image: {}", path.display()));
        }
        let jpeg_bytes = encode_jpeg_bytes(&rgb, 88)?;

        let w_f = w_px as f32;
        let h_f = h_px as f32;
        let (page_w, page_h, draw_x, draw_y, draw_w, draw_h) = if use_original {
            (w_f, h_f, 0.0f32, 0.0f32, w_f, h_f)
        } else {
            let (pw, ph) = if w_f > h_f {
                (A4_LONG_PT, A4_SHORT_PT)
            } else {
                (A4_SHORT_PT, A4_LONG_PT)
            };
            let avail_w = (pw - A4_MARGIN_PT * 2.0).max(1.0);
            let avail_h = (ph - A4_MARGIN_PT * 2.0).max(1.0);
            let scale = (avail_w / w_f).min(avail_h / h_f);
            let dw = w_f * scale;
            let dh = h_f * scale;
            let dx = (pw - dw) * 0.5;
            let dy = (ph - dh) * 0.5;
            (pw, ph, dx, dy, dw, dh)
        };

        let img_stream = Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => w_px as i64,
                "Height" => h_px as i64,
                "ColorSpace" => "DeviceRGB",
                "BitsPerComponent" => 8i64,
                "Filter" => "DCTDecode",
            },
            jpeg_bytes,
        );
        let img_id = doc.add_object(img_stream);

        let content = format!(
            "q {draw_w:.3} 0 0 {draw_h:.3} {draw_x:.3} {draw_y:.3} cm /Im0 Do Q"
        );
        let content_id = doc.add_object(Stream::new(dictionary! {}, content.into_bytes()));

        let resources = dictionary! {
            "XObject" => dictionary! {
                "Im0" => img_id,
            },
        };
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), Object::Real(page_w), Object::Real(page_h)],
            "Resources" => resources,
            "Contents" => content_id,
        });
        page_ids.push(page_id);
    }

    let kids: Vec<Object> = page_ids.iter().map(|id| Object::Reference(*id)).collect();
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => page_ids.len() as i64,
        }),
    );
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc.trailer.set("Root", catalog_id);
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create folder: {e}"))?;
    }
    doc.save(output_path)
        .map_err(|e| format!("Failed to save PDF: {e}"))?;
    Ok(page_ids.len() as u32)
}

fn is_dict_type(obj: &Object, expected: &[u8]) -> bool {
    obj.as_dict()
        .ok()
        .and_then(|d| d.get(b"Type").ok())
        .and_then(|o| o.as_name().ok())
        .map(|n| n == expected)
        .unwrap_or(false)
}

pub(crate) fn merge_pdf_files(paths: &[PathBuf], output_path: &Path) -> Result<u32, String> {
    if paths.len() < 2 {
        return Err("Select at least 2 PDF files to merge".to_string());
    }

    let mut out = Document::with_version("1.5");
    let pages_id = out.new_object_id();
    let mut next_id = out.max_id.saturating_add(1);
    let mut all_page_ids: Vec<ObjectId> = Vec::new();

    for path in paths {
        let mut doc = Document::load(path)
            .map_err(|e| format!("Failed to load PDF {}: {e}", path.display()))?;
        let orig_pages: Vec<ObjectId> = doc.get_pages().into_values().collect();
        for pid in orig_pages {
            propagate_inherited_page_attrs(&mut doc, pid);
        }

        doc.renumber_objects_with(next_id);
        next_id = doc.max_id.saturating_add(1);

        let renumbered_pages: Vec<ObjectId> = doc.get_pages().into_values().collect();
        let page_set: HashSet<ObjectId> = renumbered_pages.iter().copied().collect();

        for (id, mut obj) in doc.objects {
            if is_dict_type(&obj, b"Catalog") || is_dict_type(&obj, b"Pages") {
                continue;
            }
            if page_set.contains(&id)
                && let Ok(dict) = obj.as_dict_mut()
            {
                dict.set("Parent", Object::Reference(pages_id));
            }
            out.objects.insert(id, obj);
        }
        all_page_ids.extend(renumbered_pages);
    }

    if all_page_ids.is_empty() {
        return Err("No pages found in selected PDFs".to_string());
    }

    out.max_id = next_id.saturating_sub(1);
    let kids: Vec<Object> = all_page_ids.iter().map(|id| Object::Reference(*id)).collect();
    out.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => all_page_ids.len() as i64,
        }),
    );
    let catalog_id = out.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    out.trailer.set("Root", catalog_id);

    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create folder: {e}"))?;
    }
    out.save(output_path)
        .map_err(|e| format!("Failed to save merged PDF: {e}"))?;
    Ok(all_page_ids.len() as u32)
}

fn save_subset_pdf(src: &Document, selected_ids: &[ObjectId], out_path: &Path) -> Result<(), String> {
    let mut subset = src.clone();
    for &pid in selected_ids {
        propagate_inherited_page_attrs(&mut subset, pid);
    }

    let pages_id = subset.new_object_id();
    for &pid in selected_ids {
        if let Ok(Object::Dictionary(dict)) = subset.get_object_mut(pid) {
            dict.set("Parent", Object::Reference(pages_id));
        }
    }

    let kids: Vec<Object> = selected_ids.iter().map(|id| Object::Reference(*id)).collect();
    subset.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => selected_ids.len() as i64,
        }),
    );

    if let Ok(catalog_id) = subset.trailer.get(b"Root").and_then(|o| o.as_reference())
        && let Ok(Object::Dictionary(cat)) = subset.get_object_mut(catalog_id)
    {
        cat.set("Pages", Object::Reference(pages_id));
    } else {
        let catalog_id = subset.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        subset.trailer.set("Root", catalog_id);
    }

    subset.prune_objects();
    if let Some(parent) = out_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create folder: {e}"))?;
    }
    subset
        .save(out_path)
        .map_err(|e| format!("Failed to save extracted PDF: {e}"))?;
    Ok(())
}

pub(crate) fn extract_pdf_pages_core(
    src_path: &Path,
    range_expr: &str,
    split_individual: bool,
    out_dir: &Path,
) -> Result<(Vec<PathBuf>, u32), String> {
    let src = Document::load(src_path)
        .map_err(|e| format!("Failed to load PDF {}: {e}", src_path.display()))?;
    let pages_map: BTreeMap<u32, ObjectId> = src.get_pages();
    let max_page = pages_map.keys().copied().max().unwrap_or(0);
    if max_page == 0 {
        return Err("PDF has no pages".to_string());
    }

    let selected_nums = if split_individual && range_expr.trim().is_empty() {
        pages_map.keys().copied().collect::<Vec<_>>()
    } else {
        parse_page_ranges(range_expr, max_page)?
    };

    let stem = src_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("document");
    fs::create_dir_all(out_dir).map_err(|e| format!("Failed to create folder: {e}"))?;

    let mut written = Vec::new();
    if split_individual {
        for p in &selected_nums {
            let pid = *pages_map
                .get(p)
                .ok_or_else(|| format!("Page {p} not found"))?;
            let out_path = unique_output_path(out_dir, &format!("{stem}_p{p}"), "pdf", Some(src_path));
            save_subset_pdf(&src, &[pid], &out_path)?;
            written.push(out_path);
        }
    } else {
        let selected_ids: Vec<ObjectId> = selected_nums
            .iter()
            .filter_map(|p| pages_map.get(p).copied())
            .collect();
        if selected_ids.is_empty() {
            return Err("No matching pages found".to_string());
        }
        let out_path = unique_output_path(out_dir, &format!("{stem}_pages"), "pdf", Some(src_path));
        save_subset_pdf(&src, &selected_ids, &out_path)?;
        written.push(out_path);
    }

    Ok((written, selected_nums.len() as u32))
}

#[tauri::command]
pub async fn media_default_dirs(app: AppHandle) -> Result<MediaDefaultDirs, String> {
    Ok(MediaDefaultDirs {
        image_dir: default_output_dir(&app, "Slate Convert")
            .to_string_lossy()
            .into_owned(),
        pdf_dir: default_output_dir(&app, "Slate PDF")
            .to_string_lossy()
            .into_owned(),
    })
}

#[tauri::command]
pub async fn media_pick_images(app: AppHandle) -> Result<Vec<String>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let title = match lang.as_str() {
        "en" => "Choose images",
        "uk" => "Вибрати зображення",
        _ => "Выбрать изображения",
    };
    let filter_name = match lang.as_str() {
        "en" => "Images",
        "uk" => "Зображення",
        _ => "Изображения",
    };
    let parent_win = app.get_webview_window("main");
    crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(
            rfd::FileDialog::new()
                .set_title(title)
                .add_filter(filter_name, SUPPORTED_IMAGE_EXTS),
            parent_win.as_ref(),
        )
        .pick_files()
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
    })
    .await
}

#[tauri::command]
pub async fn media_pick_pdfs(app: AppHandle, single: Option<bool>) -> Result<Vec<String>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let is_single = single.unwrap_or(false);
    let title = match (lang.as_str(), is_single) {
        ("en", true) => "Choose a PDF file",
        ("en", false) => "Choose PDF files",
        ("uk", true) => "Вибрати PDF-файл",
        ("uk", false) => "Вибрати PDF-файли",
        (_, true) => "Выбрать PDF-файл",
        (_, false) => "Выбрать PDF-файлы",
    };
    let parent_win = app.get_webview_window("main");
    crate::run_on_sta_thread(move || {
        let dialog = crate::dialog_with_main_parent(
            rfd::FileDialog::new()
                .set_title(title)
                .add_filter("PDF", &["pdf"]),
            parent_win.as_ref(),
        );
        if is_single {
            dialog
                .pick_file()
                .into_iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect()
        } else {
            dialog
                .pick_files()
                .unwrap_or_default()
                .into_iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect()
        }
    })
    .await
}

#[tauri::command]
pub async fn media_pick_output_dir(app: AppHandle) -> Result<Option<String>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let title = match lang.as_str() {
        "en" => "Choose output folder",
        "uk" => "Вибрати папку збереження",
        _ => "Выбрать папку сохранения",
    };
    let parent_win = app.get_webview_window("main");
    crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(
            rfd::FileDialog::new().set_title(title),
            parent_win.as_ref(),
        )
        .pick_folder()
        .map(|p| p.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub async fn media_open_folder(path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Empty path".to_string());
    }
    let p = PathBuf::from(trimmed);
    let dir = if p.is_file() {
        p.parent().map(Path::to_path_buf).unwrap_or(p)
    } else {
        p
    };
    if !crate::storage::path_root_exists(&dir) {
        return Err("Target drive or folder is unavailable".to_string());
    }
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create folder: {e}"))?;
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("Failed to open folder: {e}"))?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = dir;
    }
    Ok(())
}

#[tauri::command]
pub async fn img_inspect_files(paths: Vec<String>) -> Result<Vec<ImageFileInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for raw in paths {
            let p = PathBuf::from(raw.trim());
            if !p.is_file() || !is_supported_image_ext(&p) {
                continue;
            }
            let Ok(meta) = fs::metadata(&p) else {
                continue;
            };
            let Ok((width, height)) = image::image_dimensions(&p) else {
                continue;
            };
            let fmt = ImageReader::open(&p)
                .ok()
                .and_then(|r| r.with_guessed_format().ok())
                .and_then(|r| r.format())
                .map(format_label)
                .unwrap_or_else(|| "IMG");
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("image")
                .to_string();
            out.push(ImageFileInfo {
                path: p.to_string_lossy().into_owned(),
                name,
                format: fmt.to_string(),
                width,
                height,
                size_bytes: meta.len(),
            });
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("img_inspect_files task failed: {e}"))?
}

#[tauri::command]
pub async fn img_convert_batch(
    app: AppHandle,
    req: ImageConvertRequest,
) -> Result<ImageConvertReport, String> {
    let default_dir = default_output_dir(&app, "Slate Convert");
    let lang = crate::settings::app_effective_language(&app);
    let app_clone = app.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let _suspend_guard = crate::power_mem::acquire_suspend_blocker("img_convert_batch");
        if req.paths.is_empty() {
            return Err("No images selected".to_string());
        }
        let target = req.target_format.trim().to_ascii_lowercase();
        if !matches!(target.as_str(), "webp" | "jpg" | "jpeg" | "png") {
            return Err(format!("Unsupported format: {}", req.target_format));
        }

        let alongside = req
            .output_mode
            .as_deref()
            .map(|m| m.eq_ignore_ascii_case("alongside"))
            .unwrap_or(false);
        let custom_dir = if alongside {
            default_dir.clone()
        } else {
            let (dir, fell_back) =
                crate::storage::prepare_export_dir(req.output_dir.as_deref(), &default_dir)?;
            if fell_back {
                crate::diagnostics::record_warn(
                    "ui",
                    format!(
                        "Image convert export dir unavailable ({}), fell back to {}",
                        req.output_dir.as_deref().unwrap_or(""),
                        dir.display()
                    ),
                );
            }
            dir
        };

        let mut items = Vec::new();
        let mut failed = Vec::new();
        let mut total_before = 0u64;
        let mut total_after = 0u64;
        let mut report_dir: Option<PathBuf> = if alongside { None } else { Some(custom_dir.clone()) };

        for raw in req.paths {
            let src = PathBuf::from(raw.trim());
            let dst_dir = if alongside {
                src.parent().map(Path::to_path_buf).unwrap_or_else(|| custom_dir.clone())
            } else {
                custom_dir.clone()
            };
            if report_dir.is_none() {
                report_dir = Some(dst_dir.clone());
            }
            match convert_single_image(&src, &dst_dir, &target, req.quality, req.max_dimension, req.strip_exif) {
                Ok((dst, before, after)) => {
                    total_before = total_before.saturating_add(before);
                    total_after = total_after.saturating_add(after);
                    items.push(ImageConvertItem {
                        src: src.to_string_lossy().into_owned(),
                        dst: dst.to_string_lossy().into_owned(),
                        before_bytes: before,
                        after_bytes: after,
                    });
                }
                Err(err) => {
                    let name = src
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("file");
                    failed.push(format!("{name}: {err}"));
                }
            }
        }

        let converted_count = items.len();
        let out_dir_str = report_dir
            .unwrap_or(default_dir)
            .to_string_lossy()
            .into_owned();

        if converted_count > 0 {
            let title = match lang.as_str() {
                "en" => format!("Converted {converted_count} image(s)"),
                "uk" => format!("Конвертовано зображень: {converted_count}"),
                _ => format!("Конвертировано изображений: {converted_count}"),
            };
            let subtitle = format!(
                "{} → {}",
                format_bytes_short(total_before),
                format_bytes_short(total_after)
            );
            notify_media_toast(&app_clone, title, subtitle);
        }

        Ok(ImageConvertReport {
            converted_count,
            failed,
            total_before_bytes: total_before,
            total_after_bytes: total_after,
            output_dir: out_dir_str,
            items,
            target_size_exceeded: false,
        })
    })
    .await
    .map_err(|e| format!("img_convert_batch task failed: {e}"))?
}

#[tauri::command]
pub async fn media_inspect_images(paths: Vec<String>) -> Result<Vec<InspectedImage>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for raw in paths {
            let p = PathBuf::from(raw.trim());
            if let Some(info) = inspect_single_image(&p) {
                out.push(info);
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("media_inspect_images task failed: {e}"))?
}

#[tauri::command]
pub async fn media_preview_image(
    path: String,
    options: ImageProcessOptions,
) -> Result<ImagePreviewResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let src = PathBuf::from(path.trim());
        if !src.is_file() {
            return Err("File not found".to_string());
        }
        let norm_fmt = normalize_target_format(&options.target_format)?;
        let is_svg = is_svg_path(&src);
        let img = decode_image_for_options(&src, &options)?;
        let processed = process_decoded_image(img, &options, is_svg)?;
        let filter = resolve_resize_filter(&options.filter);

        let (out_width, out_height) = if norm_fmt == "ico" {
            let max_sz = *resolve_ico_sizes(options.ico_sizes.as_deref())
                .last()
                .unwrap_or(&256);
            (max_sz, max_sz)
        } else {
            (processed.width(), processed.height())
        };

        let opaque_bg = if options.bg_mode.trim().eq_ignore_ascii_case("color") {
            parse_hex_rgb(&options.bg_color)
        } else {
            [255, 255, 255]
        };

        let max_side = processed.width().max(processed.height());
        let has_limit = norm_fmt == "jpg" && options.target_max_kb.is_some_and(|v| v > 0);
        let encode_full = max_side <= 2200 || (has_limit && max_side <= 4096);

        let (preview_data_url, estimated_bytes, chosen_quality, target_size_exceeded) =
            if encode_full {
                let encoded = encode_image_with_options_meta(&processed, &options)?;
                let est = encoded.bytes.len() as u64;
                let data_url = if matches!(norm_fmt, "png" | "jpg" | "webp" | "gif")
                    && max_side <= PREVIEW_MAX_SIDE
                {
                    let mime = match norm_fmt {
                        "jpg" => "image/jpeg",
                        "webp" => "image/webp",
                        "gif" => "image/gif",
                        _ => "image/png",
                    };
                    format!("data:{mime};base64,{}", encode_base64(&encoded.bytes))
                } else {
                    let preview_img = if norm_fmt == "ico" {
                        let max_sz = out_width.clamp(1, 256);
                        DynamicImage::ImageRgba8(build_ico_frame_image(&processed, max_sz, filter))
                    } else if processed.width() > PREVIEW_MAX_SIDE
                        || processed.height() > PREVIEW_MAX_SIDE
                    {
                        processed.resize(PREVIEW_MAX_SIDE, PREVIEW_MAX_SIDE, filter)
                    } else {
                        processed
                    };
                    if norm_fmt == "jpg" {
                        let rgb = composite_rgba_on_color(&preview_img, opaque_bg);
                        let q = encoded.chosen_quality.unwrap_or(options.quality);
                        let bytes = encode_jpeg_bytes(&rgb, q)?;
                        format!("data:image/jpeg;base64,{}", encode_base64(&bytes))
                    } else if norm_fmt == "bmp" {
                        let rgb = composite_rgba_on_color(&preview_img, opaque_bg);
                        let bytes = encode_png_bytes(
                            &DynamicImage::ImageRgb8(rgb),
                            CompressionType::Fast,
                        )?;
                        format!("data:image/png;base64,{}", encode_base64(&bytes))
                    } else {
                        let bytes = encode_png_bytes(&preview_img, CompressionType::Fast)?;
                        format!("data:image/png;base64,{}", encode_base64(&bytes))
                    }
                };
                (
                    data_url,
                    est,
                    encoded.chosen_quality,
                    encoded.target_size_exceeded,
                )
            } else {
                let preview_img = processed.resize(PREVIEW_MAX_SIDE, PREVIEW_MAX_SIDE, filter);
                let preview_encoded = encode_image_with_options_meta(&preview_img, &options)?;
                let out_area = (out_width as f64 * out_height as f64).max(1.0);
                let prev_area =
                    (preview_img.width() as f64 * preview_img.height() as f64).max(1.0);
                let est = ((preview_encoded.bytes.len() as f64)
                    * (out_area / prev_area).powf(0.85))
                .round()
                .max(1.0) as u64;
                let data_url = if norm_fmt == "jpg" {
                    let rgb = composite_rgba_on_color(&preview_img, opaque_bg);
                    let q = preview_encoded.chosen_quality.unwrap_or(options.quality);
                    let bytes = encode_jpeg_bytes(&rgb, q)?;
                    format!("data:image/jpeg;base64,{}", encode_base64(&bytes))
                } else if norm_fmt == "bmp" {
                    let rgb = composite_rgba_on_color(&preview_img, opaque_bg);
                    let bytes = encode_png_bytes(
                        &DynamicImage::ImageRgb8(rgb),
                        CompressionType::Fast,
                    )?;
                    format!("data:image/png;base64,{}", encode_base64(&bytes))
                } else {
                    let bytes = encode_png_bytes(&preview_img, CompressionType::Fast)?;
                    format!("data:image/png;base64,{}", encode_base64(&bytes))
                };
                (
                    data_url,
                    est,
                    preview_encoded.chosen_quality,
                    preview_encoded.target_size_exceeded,
                )
            };

        Ok(ImagePreviewResult {
            preview_data_url,
            out_width,
            out_height,
            estimated_bytes,
            chosen_quality,
            target_size_exceeded,
        })
    })
    .await
    .map_err(|e| format!("media_preview_image task failed: {e}"))?
}

#[tauri::command]
pub async fn media_convert_batch(
    app: AppHandle,
    paths: Vec<String>,
    options: ImageProcessOptions,
    output_dir: Option<String>,
    suffix: String,
) -> Result<ImageConvertReport, String> {
    let default_dir = default_output_dir(&app, "Slate Convert");
    let lang = crate::settings::app_effective_language(&app);
    let app_clone = app.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let _suspend_guard = crate::power_mem::acquire_suspend_blocker("media_convert_batch");
        if paths.is_empty() {
            return Err("No images selected".to_string());
        }
        let _ = normalize_target_format(&options.target_format)?;

        let custom_dir = if let Some(raw) = output_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let (dir, fell_back) = crate::storage::prepare_export_dir(Some(raw), &default_dir)?;
            if fell_back {
                crate::diagnostics::record_warn(
                    "ui",
                    format!(
                        "Image Studio export dir unavailable ({}), fell back to {}",
                        raw,
                        dir.display()
                    ),
                );
            }
            Some(dir)
        } else {
            None
        };

        let mut items = Vec::new();
        let mut failed = Vec::new();
        let mut total_before = 0u64;
        let mut total_after = 0u64;
        let mut any_exceeded = false;
        let mut report_dir = custom_dir.clone();

        for raw in paths {
            let src = PathBuf::from(raw.trim());
            let dst_dir = match custom_dir {
                Some(ref dir) => dir.clone(),
                None => src
                    .parent()
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| default_dir.clone()),
            };
            if report_dir.is_none() {
                report_dir = Some(dst_dir.clone());
            }
            match convert_image_with_options_meta(&src, &dst_dir, &options, &suffix) {
                Ok((dst, before, after, exceeded)) => {
                    total_before = total_before.saturating_add(before);
                    total_after = total_after.saturating_add(after);
                    any_exceeded |= exceeded;
                    items.push(ImageConvertItem {
                        src: src.to_string_lossy().into_owned(),
                        dst: dst.to_string_lossy().into_owned(),
                        before_bytes: before,
                        after_bytes: after,
                    });
                }
                Err(err) => {
                    let name = src
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("file");
                    failed.push(format!("{name}: {err}"));
                }
            }
        }

        let converted_count = items.len();
        let out_dir_str = report_dir
            .unwrap_or(default_dir)
            .to_string_lossy()
            .into_owned();

        if converted_count > 0 {
            let title = match lang.as_str() {
                "en" => format!("Converted {converted_count} image(s)"),
                "uk" => format!("Конвертовано зображень: {converted_count}"),
                _ => format!("Конвертировано изображений: {converted_count}"),
            };
            let subtitle = format!(
                "{} → {}",
                format_bytes_short(total_before),
                format_bytes_short(total_after)
            );
            notify_media_toast(&app_clone, title, subtitle);
        }

        Ok(ImageConvertReport {
            converted_count,
            failed,
            total_before_bytes: total_before,
            total_after_bytes: total_after,
            output_dir: out_dir_str,
            items,
            target_size_exceeded: any_exceeded,
        })
    })
    .await
    .map_err(|e| format!("media_convert_batch task failed: {e}"))?
}

fn image_studio_temp_dir() -> PathBuf {
    std::env::temp_dir().join("slate-image-studio")
}

fn cleanup_old_temp_files(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let cutoff = std::time::Duration::from_secs(24 * 60 * 60);
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if let Ok(age) = now.duration_since(modified)
            && age > cutoff
        {
            let _ = fs::remove_file(&path);
        }
    }
}

fn save_temp_image_file(bytes: &[u8], stem_hint: &str, ext: &str) -> Result<String, String> {
    let dir = image_studio_temp_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create temp folder: {e}"))?;
    cleanup_old_temp_files(&dir);
    let path = unique_output_path(&dir, stem_hint, ext, None);
    fs::write(&path, bytes).map_err(|e| format!("Failed to save temp image: {e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn media_paste_clipboard_image() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let Some(clip) = crate::clipboard::read_live_clipboard_image()? else {
            return Ok(None);
        };
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let seq = TOAST_SEQ.fetch_add(1, Ordering::Relaxed);
        let stem = format!("clipboard-{ts}-{seq}");

        match clip {
            crate::clipboard::LiveClipboardImage::Png(bytes) => {
                save_temp_image_file(&bytes, &stem, "png").map(Some)
            }
            crate::clipboard::LiveClipboardImage::Bgra32Dib { dib, width, height } => {
                let w = width as usize;
                let h = height as usize;
                let expected = w.saturating_mul(h).saturating_mul(4);
                if dib.len() < 40 + expected || w == 0 || h == 0 {
                    return Err("Invalid clipboard bitmap".to_string());
                }
                let src_px = &dib[40..40 + expected];
                let mut rgba = RgbaImage::new(width, height);
                for y in 0..h {
                    // Canonical normalized DIB is bottom-up BGRA32.
                    let src_row = (h - 1 - y) * w * 4;
                    for x in 0..w {
                        let s = src_row + x * 4;
                        rgba.put_pixel(
                            x as u32,
                            y as u32,
                            Rgba([src_px[s + 2], src_px[s + 1], src_px[s], src_px[s + 3]]),
                        );
                    }
                }
                let png = encode_png_bytes(&DynamicImage::ImageRgba8(rgba), CompressionType::Fast)?;
                save_temp_image_file(&png, &stem, "png").map(Some)
            }
        }
    })
    .await
    .map_err(|e| format!("media_paste_clipboard_image task failed: {e}"))?
}

#[tauri::command]
pub async fn media_save_temp_bytes(
    bytes: Vec<u8>,
    name: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        const MAX_TEMP_BYTES: usize = 64 * 1024 * 1024;
        if bytes.is_empty() || bytes.len() > MAX_TEMP_BYTES {
            return Err("Invalid image size".to_string());
        }
        let hint_name = name.as_deref().unwrap_or("clipboard");
        let hint_path = Path::new(hint_name);
        let ext_from_name = hint_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .filter(|e| SUPPORTED_IMAGE_EXTS.contains(&e.as_str()));

        let ext = if let Ok(fmt) = image::guess_format(&bytes) {
            match fmt {
                ImageFormat::Png => "png",
                ImageFormat::Jpeg => "jpg",
                ImageFormat::WebP => "webp",
                ImageFormat::Bmp => "bmp",
                ImageFormat::Tiff => "tiff",
                ImageFormat::Tga => "tga",
                ImageFormat::Gif => "gif",
                ImageFormat::Ico => "ico",
                ImageFormat::Qoi => "qoi",
                _ => ext_from_name.as_deref().unwrap_or("png"),
            }
        } else {
            let head = std::str::from_utf8(&bytes[..bytes.len().min(512)]).unwrap_or("");
            if head.to_ascii_lowercase().contains("<svg") {
                "svg"
            } else if let Some(ref e) = ext_from_name {
                e.as_str()
            } else {
                return Err("Unsupported image format".to_string());
            }
        };

        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let seq = TOAST_SEQ.fetch_add(1, Ordering::Relaxed);
        let stem_base = hint_path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("clipboard");
        let stem = format!("{}-{ts}-{seq}", sanitize_stem(stem_base));
        save_temp_image_file(&bytes, &stem, ext)
    })
    .await
    .map_err(|e| format!("media_save_temp_bytes task failed: {e}"))?
}

#[tauri::command]
pub async fn media_copy_result_to_clipboard(
    app: AppHandle,
    path: String,
    options: ImageProcessOptions,
) -> Result<CopyResultInfo, String> {
    let lang = crate::settings::app_effective_language(&app);
    let app_clone = app.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let src = PathBuf::from(path.trim());
        if !src.is_file() {
            return Err("File not found".to_string());
        }
        let norm_fmt = normalize_target_format(&options.target_format)?;
        let is_svg = is_svg_path(&src);
        let img = decode_image_for_options(&src, &options)?;
        let processed = process_decoded_image(img, &options, is_svg)?;
        let encoded = encode_image_with_options_meta(&processed, &options)?;
        let estimated_bytes = encoded.bytes.len() as u64;

        let opaque_bg = if options.bg_mode.trim().eq_ignore_ascii_case("color") {
            parse_hex_rgb(&options.bg_color)
        } else {
            [255, 255, 255]
        };

        let clip_img = if norm_fmt == "ico" {
            let max_sz = *resolve_ico_sizes(options.ico_sizes.as_deref())
                .last()
                .unwrap_or(&256);
            let filter = resolve_resize_filter(&options.filter);
            DynamicImage::ImageRgba8(build_ico_frame_image(&processed, max_sz, filter))
        } else if norm_fmt == "jpg" || norm_fmt == "bmp" {
            DynamicImage::ImageRgb8(composite_rgba_on_color(&processed, opaque_bg))
        } else {
            processed
        };

        let (out_width, out_height) = (clip_img.width(), clip_img.height());
        let clip_png = encode_png_bytes(&clip_img, CompressionType::Fast)?;
        crate::clipboard::write_png_to_clipboard(&clip_png)?;

        let title = match lang.as_str() {
            "en" => "Copied to clipboard".to_string(),
            "uk" => "Скопійовано в буфер".to_string(),
            _ => "Скопировано в буфер".to_string(),
        };
        let subtitle = format!("{out_width} × {out_height} · {}", format_bytes_short(estimated_bytes));
        notify_media_toast(&app_clone, title, subtitle);

        Ok(CopyResultInfo {
            out_width,
            out_height,
            estimated_bytes,
        })
    })
    .await
    .map_err(|e| format!("media_copy_result_to_clipboard task failed: {e}"))?
}

#[tauri::command]
pub async fn pdf_inspect_files(paths: Vec<String>) -> Result<Vec<PdfFileInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for raw in paths {
            let p = PathBuf::from(raw.trim());
            if !p.is_file() {
                continue;
            }
            let is_pdf = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("pdf"))
                .unwrap_or(false);
            if !is_pdf {
                continue;
            }
            let Ok(meta) = fs::metadata(&p) else {
                continue;
            };
            let Ok(doc) = Document::load(&p) else {
                continue;
            };
            let page_count = doc.get_pages().len() as u32;
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("document.pdf")
                .to_string();
            out.push(PdfFileInfo {
                path: p.to_string_lossy().into_owned(),
                name,
                page_count,
                size_bytes: meta.len(),
            });
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("pdf_inspect_files task failed: {e}"))?
}

fn sum_file_sizes(paths: &[PathBuf]) -> u64 {
    paths
        .iter()
        .filter_map(|p| fs::metadata(p).ok().map(|m| m.len()))
        .sum()
}

#[tauri::command]
pub async fn pdf_images_to_pdf(
    app: AppHandle,
    req: ImagesToPdfRequest,
) -> Result<PdfActionResult, String> {
    let default_dir = default_output_dir(&app, "Slate PDF");
    let lang = crate::settings::app_effective_language(&app);
    let app_clone = app.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let _suspend_guard = crate::power_mem::acquire_suspend_blocker("pdf_images_to_pdf");
        let paths: Vec<PathBuf> = req
            .paths
            .into_iter()
            .map(|s| PathBuf::from(s.trim()))
            .filter(|p| p.is_file() && is_supported_image_ext(p))
            .collect();
        if paths.is_empty() {
            return Err("No valid images selected".to_string());
        }

        let (out_dir, fell_back) =
            crate::storage::prepare_export_dir(req.output_dir.as_deref(), &default_dir)?;
        if fell_back {
            crate::diagnostics::record_warn(
                "ui",
                format!(
                    "PDF Tools export dir unavailable ({}), fell back to {}",
                    req.output_dir.as_deref().unwrap_or(""),
                    out_dir.display()
                ),
            );
        }

        let raw_stem = req
            .output_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.strip_suffix(".pdf").or_else(|| s.strip_suffix(".PDF")).unwrap_or(s))
            .unwrap_or("slate_images");
        let out_path = unique_output_path(&out_dir, raw_stem, "pdf", None);
        let page_count = build_pdf_from_images(&paths, &req.page_mode, &out_path)?;
        let total_bytes = sum_file_sizes(std::slice::from_ref(&out_path));

        let title = match lang.as_str() {
            "en" => "PDF created".to_string(),
            "uk" => "PDF створено".to_string(),
            _ => "PDF создан".to_string(),
        };
        let subtitle = format!(
            "{} · {}",
            out_path.file_name().and_then(|n| n.to_str()).unwrap_or("output.pdf"),
            format_bytes_short(total_bytes)
        );
        notify_media_toast(&app_clone, title, subtitle);

        Ok(PdfActionResult {
            output_dir: out_dir.to_string_lossy().into_owned(),
            files: vec![out_path.to_string_lossy().into_owned()],
            page_count,
            total_bytes,
        })
    })
    .await
    .map_err(|e| format!("pdf_images_to_pdf task failed: {e}"))?
}

#[tauri::command]
pub async fn pdf_merge(
    app: AppHandle,
    paths: Vec<String>,
    output_dir: Option<String>,
    output_name: Option<String>,
) -> Result<PdfActionResult, String> {
    let default_dir = default_output_dir(&app, "Slate PDF");
    let lang = crate::settings::app_effective_language(&app);
    let app_clone = app.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let _suspend_guard = crate::power_mem::acquire_suspend_blocker("pdf_merge");
        let src_paths: Vec<PathBuf> = paths
            .into_iter()
            .map(|s| PathBuf::from(s.trim()))
            .filter(|p| p.is_file())
            .collect();
        if src_paths.len() < 2 {
            return Err("Select at least 2 PDF files to merge".to_string());
        }

        let (out_dir, fell_back) =
            crate::storage::prepare_export_dir(output_dir.as_deref(), &default_dir)?;
        if fell_back {
            crate::diagnostics::record_warn(
                "ui",
                format!(
                    "PDF merge export dir unavailable ({}), fell back to {}",
                    output_dir.as_deref().unwrap_or(""),
                    out_dir.display()
                ),
            );
        }

        let raw_stem = output_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.strip_suffix(".pdf").or_else(|| s.strip_suffix(".PDF")).unwrap_or(s))
            .unwrap_or("slate_merged");
        let out_path = unique_output_path(&out_dir, raw_stem, "pdf", None);
        let page_count = merge_pdf_files(&src_paths, &out_path)?;
        let total_bytes = sum_file_sizes(std::slice::from_ref(&out_path));

        let title = match lang.as_str() {
            "en" => "PDFs merged".to_string(),
            "uk" => "PDF об'єднано".to_string(),
            _ => "PDF объединены".to_string(),
        };
        let subtitle = format!(
            "{} · {}",
            out_path.file_name().and_then(|n| n.to_str()).unwrap_or("merged.pdf"),
            format_bytes_short(total_bytes)
        );
        notify_media_toast(&app_clone, title, subtitle);

        Ok(PdfActionResult {
            output_dir: out_dir.to_string_lossy().into_owned(),
            files: vec![out_path.to_string_lossy().into_owned()],
            page_count,
            total_bytes,
        })
    })
    .await
    .map_err(|e| format!("pdf_merge task failed: {e}"))?
}

#[tauri::command]
pub async fn pdf_extract_pages(
    app: AppHandle,
    path: String,
    range_expr: String,
    split_individual: bool,
    output_dir: Option<String>,
) -> Result<PdfActionResult, String> {
    let default_dir = default_output_dir(&app, "Slate PDF");
    let lang = crate::settings::app_effective_language(&app);
    let app_clone = app.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let _suspend_guard = crate::power_mem::acquire_suspend_blocker("pdf_extract_pages");
        let src_path = PathBuf::from(path.trim());
        if !src_path.is_file() {
            return Err("PDF file not found".to_string());
        }
        let (out_dir, fell_back) =
            crate::storage::prepare_export_dir(output_dir.as_deref(), &default_dir)?;
        if fell_back {
            crate::diagnostics::record_warn(
                "ui",
                format!(
                    "PDF extract export dir unavailable ({}), fell back to {}",
                    output_dir.as_deref().unwrap_or(""),
                    out_dir.display()
                ),
            );
        }

        let (written, page_count) =
            extract_pdf_pages_core(&src_path, &range_expr, split_individual, &out_dir)?;
        let total_bytes = sum_file_sizes(&written);

        let title = match lang.as_str() {
            "en" => format!("Extracted {page_count} page(s)"),
            "uk" => format!("Витягнуто сторінок: {page_count}"),
            _ => format!("Извлечено страниц: {page_count}"),
        };
        let subtitle = format_bytes_short(total_bytes);
        notify_media_toast(&app_clone, title, subtitle);

        Ok(PdfActionResult {
            output_dir: out_dir.to_string_lossy().into_owned(),
            files: written
                .into_iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect(),
            page_count,
            total_bytes,
        })
    })
    .await
    .map_err(|e| format!("pdf_extract_pages task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    fn make_temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("slate_media_tools_{tag}_{nanos}"));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn write_synthetic_rgba_png(path: &Path, w: u32, h: u32, r: u8, g: u8, b: u8) {
        let mut img = image::RgbaImage::new(w, h);
        for (x, y, px) in img.enumerate_pixels_mut() {
            if x < 8 && y < 8 {
                *px = Rgba([0, 0, 0, 0]);
            } else {
                *px = Rgba([r, g, b, 255]);
            }
        }
        img.save(path).expect("save synthetic png");
    }

    #[test]
    fn test_parse_page_ranges() {
        assert_eq!(parse_page_ranges("1-3, 5, 8-9", 10).unwrap(), vec![1, 2, 3, 5, 8, 9]);
        assert_eq!(parse_page_ranges("2, 1-3, 2", 5).unwrap(), vec![2, 1, 3]);
        assert!(parse_page_ranges("", 5).is_err());
        assert!(parse_page_ranges("   ", 5).is_err());
        assert!(parse_page_ranges("5-2", 10).is_err());
        assert!(parse_page_ranges("0", 10).is_err());
        assert!(parse_page_ranges("1-11", 10).is_err());
        assert!(parse_page_ranges("1-2-3", 10).is_err());
    }

    #[test]
    fn test_unique_output_path() {
        let dir = make_temp_dir("unique");
        let base = dir.join("photo.jpg");
        fs::write(&base, b"a").unwrap();

        let p1 = unique_output_path(&dir, "photo", "jpg", None);
        assert_eq!(p1.file_name().unwrap().to_str().unwrap(), "photo (1).jpg");
        fs::write(&p1, b"b").unwrap();

        let p2 = unique_output_path(&dir, "photo", "jpg", None);
        assert_eq!(p2.file_name().unwrap().to_str().unwrap(), "photo (2).jpg");

        let clean = dir.join("fresh.png");
        let avoided = unique_output_path(&dir, "fresh", "png", Some(&clean));
        assert_eq!(avoided.file_name().unwrap().to_str().unwrap(), "fresh (1).png");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_convert_synthetic_rgba_png_to_jpg_and_webp() {
        let dir = make_temp_dir("convert");
        let src = dir.join("sample.png");
        write_synthetic_rgba_png(&src, 16, 16, 40, 120, 220);

        let (jpg_path, before, jpg_after) =
            convert_single_image(&src, &dir, "jpg", 85, None, true).expect("jpg convert");
        assert!(before > 0 && jpg_after > 0);
        let jpg_img = ImageReader::open(&jpg_path).unwrap().decode().unwrap().to_rgb8();
        assert_eq!(jpg_img.dimensions(), (16, 16));
        let corner = jpg_img.get_pixel(0, 0).0;
        assert!(corner[0] > 235 && corner[1] > 235 && corner[2] > 235, "transparent corner should composite to white, got {corner:?}");

        let (webp_path, _, webp_after) =
            convert_single_image(&src, &dir, "webp", 85, None, true).expect("webp convert");
        assert!(webp_after > 0);
        let webp_img = ImageReader::open(&webp_path).unwrap().decode().unwrap();
        assert_eq!((webp_img.width(), webp_img.height()), (16, 16));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_images_to_pdf_merge_and_extract_roundtrip() {
        let dir = make_temp_dir("pdf");
        let img1 = dir.join("p1.png");
        let img2 = dir.join("p2.png");
        write_synthetic_rgba_png(&img1, 16, 16, 220, 60, 60);
        write_synthetic_rgba_png(&img2, 24, 16, 60, 180, 90);

        let combined = dir.join("two_pages.pdf");
        let count = build_pdf_from_images(&[img1, img2], "a4", &combined).expect("build pdf");
        assert_eq!(count, 2);

        let loaded = Document::load(&combined).expect("load generated pdf");
        assert_eq!(loaded.get_pages().len(), 2);

        let (extracted, ex_count) =
            extract_pdf_pages_core(&combined, "2", false, &dir).expect("extract page 2");
        assert_eq!(ex_count, 1);
        assert_eq!(extracted.len(), 1);
        let ex_doc = Document::load(&extracted[0]).expect("load extracted pdf");
        assert_eq!(ex_doc.get_pages().len(), 1);

        let merged = dir.join("merged.pdf");
        let merged_count =
            merge_pdf_files(&[combined.clone(), extracted[0].clone()], &merged).expect("merge pdfs");
        assert_eq!(merged_count, 3);
        let merged_doc = Document::load(&merged).expect("load merged pdf");
        assert_eq!(merged_doc.get_pages().len(), 3);

        let _ = fs::remove_dir_all(&dir);
    }

    fn base_opts(fmt: &str) -> ImageProcessOptions {
        ImageProcessOptions {
            target_format: fmt.to_string(),
            quality: 88,
            rotate: 0,
            flip_h: false,
            flip_v: false,
            fit_mode: "original".to_string(),
            target_w: None,
            target_h: None,
            scale_percent: None,
            no_upscale: false,
            bg_mode: "transparent".to_string(),
            bg_color: "#ffffff".to_string(),
            anchor: "center".to_string(),
            filter: "lanczos3".to_string(),
            ico_sizes: None,
            padding_px: 0,
            corner_radius_px: 0,
            target_max_kb: None,
        }
    }

    #[test]
    fn test_convert_all_supported_output_formats() {
        let dir = make_temp_dir("all_formats");
        let src = dir.join("base.png");
        write_synthetic_rgba_png(&src, 32, 24, 60, 140, 230);

        for fmt in ["png", "jpeg", "webp", "ico", "bmp", "tiff", "tga", "gif", "qoi"] {
            let mut opts = base_opts(fmt);
            if fmt == "ico" {
                opts.ico_sizes = Some(vec![16, 32, 48, 64, 256]);
            }
            let (dst, before, after) =
                convert_image_with_options(&src, &dir, &opts, &format!("_{fmt}"))
                    .unwrap_or_else(|e| panic!("failed for format {fmt}: {e}"));
            assert!(dst.is_file(), "missing output file for {fmt}");
            assert!(before > 0 && after > 0, "empty output for {fmt}");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_fit_modes_resize_contain_cover_stretch() {
        // Build 40x20 image: left half blue, right half green
        let mut raw = RgbaImage::new(40, 20);
        for (x, _y, px) in raw.enumerate_pixels_mut() {
            *px = if x < 20 {
                Rgba([10, 60, 240, 255])
            } else {
                Rgba([20, 220, 80, 255])
            };
        }
        let img = DynamicImage::ImageRgba8(raw);

        // resize with no_upscale keeps original 40x20 when asked for 100x100
        let mut r_up = base_opts("png");
        r_up.fit_mode = "resize".to_string();
        r_up.target_w = Some(100);
        r_up.target_h = Some(100);
        r_up.no_upscale = true;
        let out_up = process_dynamic_image(img.clone(), &r_up).unwrap();
        assert_eq!((out_up.width(), out_up.height()), (40, 20));

        // resize with scale_percent = 50%
        let mut r_pct = base_opts("png");
        r_pct.fit_mode = "resize".to_string();
        r_pct.scale_percent = Some(50.0);
        let out_pct = process_dynamic_image(img.clone(), &r_pct).unwrap();
        assert_eq!((out_pct.width(), out_pct.height()), (20, 10));

        // contain into 40x40 with solid red background
        let mut contain = base_opts("png");
        contain.fit_mode = "contain".to_string();
        contain.target_w = Some(40);
        contain.target_h = Some(40);
        contain.bg_mode = "color".to_string();
        contain.bg_color = "#ff0000".to_string();
        let out_contain = process_dynamic_image(img.clone(), &contain).unwrap().to_rgba8();
        assert_eq!(out_contain.dimensions(), (40, 40));
        assert_eq!(out_contain.get_pixel(0, 0).0, [255, 0, 0, 255]);

        // cover into 20x20 with center-left vs center-right anchor
        let mut cover_l = base_opts("png");
        cover_l.fit_mode = "cover".to_string();
        cover_l.target_w = Some(20);
        cover_l.target_h = Some(20);
        cover_l.anchor = "center-left".to_string();
        let out_l = process_dynamic_image(img.clone(), &cover_l).unwrap().to_rgba8();
        assert_eq!(out_l.dimensions(), (20, 20));
        assert!(out_l.get_pixel(10, 10).0[2] > 200, "left anchor should keep blue half");

        let mut cover_r = cover_l;
        cover_r.anchor = "center-right".to_string();
        let out_r = process_dynamic_image(img.clone(), &cover_r).unwrap().to_rgba8();
        assert_eq!(out_r.dimensions(), (20, 20));
        assert!(out_r.get_pixel(10, 10).0[1] > 180, "right anchor should keep green half");

        // stretch into 30x50
        let mut stretch = base_opts("png");
        stretch.fit_mode = "stretch".to_string();
        stretch.target_w = Some(30);
        stretch.target_h = Some(50);
        let out_stretch = process_dynamic_image(img, &stretch).unwrap();
        assert_eq!((out_stretch.width(), out_stretch.height()), (30, 50));
    }

    #[test]
    fn test_rotate_90_swaps_dimensions_and_flips() {
        let mut raw = RgbaImage::new(30, 12);
        raw.put_pixel(0, 0, Rgba([255, 0, 0, 255]));
        let img = DynamicImage::ImageRgba8(raw);

        let mut rot = base_opts("png");
        rot.rotate = 90;
        let out_rot = process_dynamic_image(img.clone(), &rot).unwrap();
        assert_eq!((out_rot.width(), out_rot.height()), (12, 30));

        let mut flipped = base_opts("png");
        flipped.flip_h = true;
        let out_flip = process_dynamic_image(img, &flipped).unwrap().to_rgba8();
        assert_eq!(out_flip.get_pixel(29, 0).0, [255, 0, 0, 255]);
    }

    #[test]
    fn test_svg_rasterization_to_png() {
        let dir = make_temp_dir("svg");
        let svg_path = dir.join("badge.svg");
        fs::write(
            &svg_path,
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="16" viewBox="0 0 32 16"><rect width="32" height="16" fill="#22aa66"/></svg>"##,
        )
        .unwrap();

        let info = inspect_single_image(&svg_path).expect("inspect svg");
        assert_eq!(info.format, "SVG");
        assert_eq!((info.width, info.height), (32, 16));
        assert!(info.thumb_data_url.starts_with("data:image/png;base64,"));

        let mut opts = base_opts("png");
        opts.fit_mode = "resize".to_string();
        opts.scale_percent = Some(200.0);
        let (dst, _, after) =
            convert_image_with_options(&svg_path, &dir, &opts, "").expect("convert svg to png");
        assert!(after > 0);
        let decoded = ImageReader::open(&dst).unwrap().decode().unwrap().to_rgba8();
        assert_eq!(decoded.dimensions(), (64, 32));
        let mid = decoded.get_pixel(32, 16).0;
        assert!(
            mid[0].abs_diff(0x22) <= 2 && mid[1].abs_diff(0xaa) <= 2 && mid[2].abs_diff(0x66) <= 2,
            "unexpected svg pixel: {mid:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_edge_color_detects_solid_border() {
        let mut raw = RgbaImage::new(40, 40);
        for (x, y, px) in raw.enumerate_pixels_mut() {
            let is_border = x < 4 || x >= 36 || y < 4 || y >= 36;
            *px = if is_border {
                Rgba([0x20, 0x60, 0xa0, 255])
            } else {
                Rgba([250, 10, 10, 255])
            };
        }
        let color = compute_edge_color(&DynamicImage::ImageRgba8(raw));
        assert_eq!(color.as_deref(), Some("#2060a0"));
    }

    #[test]
    fn test_contain_with_blur_canvas_has_exact_size_and_no_alpha_holes() {
        let mut raw = RgbaImage::new(60, 20);
        for (x, _y, px) in raw.enumerate_pixels_mut() {
            *px = if x < 30 {
                Rgba([20, 140, 240, 255])
            } else {
                Rgba([240, 100, 30, 255])
            };
        }
        let mut opts = base_opts("png");
        opts.fit_mode = "contain".to_string();
        opts.target_w = Some(64);
        opts.target_h = Some(64);
        opts.bg_mode = "blur".to_string();
        let out = process_dynamic_image(DynamicImage::ImageRgba8(raw), &opts)
            .expect("contain blur")
            .to_rgba8();
        assert_eq!(out.dimensions(), (64, 64));
        assert!(out.pixels().all(|p| p.0[3] == 255), "blur canvas must have zero transparent holes");
    }

    #[test]
    fn test_padding_and_rounded_corners_png() {
        let raw = RgbaImage::from_pixel(40, 40, Rgba([50, 180, 120, 255]));
        let mut opts = base_opts("png");
        opts.padding_px = 10;
        opts.corner_radius_px = 12;
        opts.bg_mode = "transparent".to_string();
        let out = process_dynamic_image(DynamicImage::ImageRgba8(raw), &opts)
            .expect("pad + radius")
            .to_rgba8();
        assert_eq!(out.dimensions(), (60, 60));
        // Outer padding corner must be transparent
        assert_eq!(out.get_pixel(0, 0).0[3], 0);
        // Inner rounded corner (10, 10) must be rounded out (transparent)
        assert_eq!(out.get_pixel(10, 10).0[3], 0);
        // Center pixel must be fully opaque original color
        assert_eq!(out.get_pixel(30, 30).0, [50, 180, 120, 255]);
    }

    #[test]
    fn test_target_max_kb_binary_search_jpeg() {
        let mut raw = RgbaImage::new(320, 240);
        for (x, y, px) in raw.enumerate_pixels_mut() {
            // Pseudo-noise + gradient so JPEG size varies meaningfully across quality levels
            let h = x
                .wrapping_mul(374761393)
                .wrapping_add(y.wrapping_mul(668265263));
            let r = ((h ^ (h >> 13)) & 0xff) as u8;
            let g = (((x * 3 + y) % 256) ^ ((h >> 8) & 0x7f)) as u8;
            let b = (((y * 5 + x * 2) % 256) ^ ((h >> 16) & 0x7f)) as u8;
            *px = Rgba([r, g, b, 255]);
        }
        let mut opts = base_opts("jpeg");
        opts.target_max_kb = Some(18);
        let encoded = encode_image_with_options_meta(&DynamicImage::ImageRgba8(raw), &opts)
            .expect("target max kb encode");
        assert!(!encoded.target_size_exceeded, "18 KB should fit for 320x240");
        assert!(encoded.bytes.len() <= 18 * 1024);
        assert!(matches!(encoded.chosen_quality, Some(q) if (1..=98).contains(&q)));
    }
}
