//! Offline image converter and pure-Rust PDF tools (`image` + `lopdf`, no C/C++ sys crates).

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::imageops::FilterType as ResizeFilter;
use image::{ColorType, DynamicImage, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Rgb, RgbImage};
use lopdf::{dictionary, Document, Object, ObjectId, Stream};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

static TOAST_SEQ: AtomicU64 = AtomicU64::new(1);

const SUPPORTED_IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp"];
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
        sound: "none".to_string(),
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
        _ => "IMG",
    }
}

fn decode_image_with_orientation(path: &Path) -> Result<DynamicImage, String> {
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

fn composite_rgba_on_white(img: &DynamicImage) -> RgbImage {
    if !img.color().has_alpha() {
        return img.to_rgb8();
    }
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut rgb = RgbImage::new(w, h);
    for (x, y, px) in rgba.enumerate_pixels() {
        let [r, g, b, a] = px.0;
        let af = a as f32 / 255.0;
        let out_r = (r as f32 * af + 255.0 * (1.0 - af)).round().clamp(0.0, 255.0) as u8;
        let out_g = (g as f32 * af + 255.0 * (1.0 - af)).round().clamp(0.0, 255.0) as u8;
        let out_b = (b as f32 * af + 255.0 * (1.0 - af)).round().clamp(0.0, 255.0) as u8;
        rgb.put_pixel(x, y, Rgb([out_r, out_g, out_b]));
    }
    rgb
}

fn encode_jpeg_bytes(rgb: &RgbImage, quality: u8) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let mut enc = JpegEncoder::new_with_quality(&mut buf, quality.clamp(10, 100));
    enc.encode_image(rgb)
        .map_err(|e| format!("JPEG encode failed: {e}"))?;
    Ok(buf)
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
        let custom_dir = req
            .output_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| default_dir.clone());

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
        })
    })
    .await
    .map_err(|e| format!("img_convert_batch task failed: {e}"))?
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
        let paths: Vec<PathBuf> = req
            .paths
            .into_iter()
            .map(|s| PathBuf::from(s.trim()))
            .filter(|p| p.is_file() && is_supported_image_ext(p))
            .collect();
        if paths.is_empty() {
            return Err("No valid images selected".to_string());
        }

        let out_dir = req
            .output_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or(default_dir);
        fs::create_dir_all(&out_dir).map_err(|e| format!("Failed to create folder: {e}"))?;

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
        let src_paths: Vec<PathBuf> = paths
            .into_iter()
            .map(|s| PathBuf::from(s.trim()))
            .filter(|p| p.is_file())
            .collect();
        if src_paths.len() < 2 {
            return Err("Select at least 2 PDF files to merge".to_string());
        }

        let out_dir = output_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or(default_dir);
        fs::create_dir_all(&out_dir).map_err(|e| format!("Failed to create folder: {e}"))?;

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
        let src_path = PathBuf::from(path.trim());
        if !src_path.is_file() {
            return Err("PDF file not found".to_string());
        }
        let out_dir = output_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or(default_dir);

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
}
