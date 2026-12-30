//! Asset-protocol file references and lossy/bounded disk cache compression for covers & wallpapers.

use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{ImageFormat, ImageReader};
use serde::Serialize;
use std::fs::{self, File};
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::UNIX_EPOCH;

pub const COVER_MAX_W: u32 = 450;
pub const COVER_MAX_H: u32 = 675;
pub const COVER_JPEG_QUALITY: u8 = 84;
const COVER_PASSTHROUGH_BYTES: usize = 140 * 1024;

pub const WALLPAPER_MAX_SIDE: u32 = 2560;
pub const WALLPAPER_JPEG_QUALITY: u8 = 90;
const WALLPAPER_PASSTHROUGH_BYTES: usize = 2 * 1024 * 1024;

static COMPACTION_STARTED: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AssetFileRef {
    pub path: String,
    pub mtime_ms: u64,
}

/// Strips Windows verbatim prefixes (`\\?\`, `\\?\UNC\`) so Tauri `assetProtocol` scope matching works.
pub fn clean_asset_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    raw.into_owned()
}

pub fn asset_ref_for_path(path: &Path) -> Option<AssetFileRef> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some(AssetFileRef {
        path: clean_asset_path(path),
        mtime_ms,
    })
}

fn image_dimensions_from_bytes(bytes: &[u8]) -> Option<(ImageFormat, u32, u32)> {
    let fmt = image::guess_format(bytes).ok()?;
    let dims = ImageReader::with_format(Cursor::new(bytes), fmt)
        .into_dimensions()
        .ok()?;
    Some((fmt, dims.0, dims.1))
}

fn encode_jpeg(img: &image::DynamicImage, quality: u8) -> Option<Vec<u8>> {
    let rgb = img.to_rgb8();
    let mut out = Vec::with_capacity(32 * 1024);
    let mut enc = JpegEncoder::new_with_quality(&mut out, quality);
    enc.encode_image(&rgb).ok()?;
    Some(out)
}

fn write_file_atomic(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = target.with_extension(format!(
        "{}.tmp",
        target
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("bin")
    ));
    let res = (|| {
        let mut f = File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        if target.exists() {
            let _ = fs::remove_file(target);
        }
        fs::rename(&tmp, target)
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

/// Resizes and encodes cover bytes to at most `450x675` JPEG q=84, preserving aspect ratio.
/// Small JPEG/WebP files already within bounds pass through untouched.
pub fn compress_cover_bytes(bytes: &[u8]) -> Option<(Vec<u8>, &'static str)> {
    if bytes.len() < 64 {
        return None;
    }
    let (fmt, w, h) = image_dimensions_from_bytes(bytes)?;
    if bytes.len() <= COVER_PASSTHROUGH_BYTES && w <= COVER_MAX_W && h <= COVER_MAX_H {
        match fmt {
            ImageFormat::Jpeg => return Some((bytes.to_vec(), "jpg")),
            ImageFormat::WebP => return Some((bytes.to_vec(), "webp")),
            _ => {}
        }
    }

    let img = image::load_from_memory(bytes).ok()?;
    let resized = if w > COVER_MAX_W || h > COVER_MAX_H {
        img.resize(COVER_MAX_W, COVER_MAX_H, FilterType::Triangle)
    } else {
        img
    };
    let encoded = encode_jpeg(&resized, COVER_JPEG_QUALITY)?;
    Some((encoded, "jpg"))
}

pub fn save_compressed_cover_atomic(dir: &Path, stem: &str, bytes: &[u8]) -> Option<AssetFileRef> {
    let (out_bytes, ext) = compress_cover_bytes(bytes)?;
    fs::create_dir_all(dir).ok()?;
    for old_ext in ["jpg", "jpeg", "png", "webp"] {
        if old_ext != ext {
            let old = dir.join(format!("{stem}.{old_ext}"));
            if old.is_file() {
                let _ = fs::remove_file(old);
            }
        }
    }
    let target = dir.join(format!("{stem}.{ext}"));
    write_file_atomic(&target, &out_bytes).ok()?;
    asset_ref_for_path(&target)
}

/// Compresses user wallpapers down to max `2560px` on the longest side (JPEG q=90).
pub fn compress_wallpaper_bytes(bytes: &[u8], orig_ext: &str) -> Result<(Vec<u8>, &'static str), String> {
    if bytes.len() < 64 {
        return Err("invalid_image".to_string());
    }
    let (fmt, w, h) =
        image_dimensions_from_bytes(bytes).ok_or_else(|| "unsupported_image".to_string())?;
    let canon_ext = match orig_ext.to_ascii_lowercase().as_str() {
        "webp" => "webp",
        "png" => "png",
        _ => "jpg",
    };

    if matches!(fmt, ImageFormat::Jpeg | ImageFormat::WebP)
        && bytes.len() <= WALLPAPER_PASSTHROUGH_BYTES
        && w <= WALLPAPER_MAX_SIDE
        && h <= WALLPAPER_MAX_SIDE
    {
        return Ok((bytes.to_vec(), if fmt == ImageFormat::WebP { "webp" } else { "jpg" }));
    }

    if fmt == ImageFormat::Png
        && bytes.len() <= 1024 * 1024
        && w <= WALLPAPER_MAX_SIDE
        && h <= WALLPAPER_MAX_SIDE
        && canon_ext == "png"
    {
        return Ok((bytes.to_vec(), "png"));
    }

    let img = image::load_from_memory(bytes).map_err(|e| format!("Failed to decode image: {e}"))?;
    let resized = if w > WALLPAPER_MAX_SIDE || h > WALLPAPER_MAX_SIDE {
        img.resize(WALLPAPER_MAX_SIDE, WALLPAPER_MAX_SIDE, FilterType::Triangle)
    } else {
        img
    };
    let encoded =
        encode_jpeg(&resized, WALLPAPER_JPEG_QUALITY).ok_or_else(|| "encode_failed".to_string())?;
    Ok((encoded, "jpg"))
}

#[cfg(windows)]
fn lower_thread_priority() {
    use windows::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
    };
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    }
}

#[cfg(not(windows))]
fn lower_thread_priority() {}

/// Lazily compacts oversized files in `app_cache_dir/covers/` once per session on a low-priority thread.
/// Preserves exact filenames for `local_*` / `custom_*` so persisted `localStorage` paths never break.
pub fn spawn_lazy_cover_cache_compaction(cache_dir: PathBuf) {
    if COMPACTION_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    let _ = std::thread::Builder::new()
        .name("slate-cover-compact".to_string())
        .spawn(move || {
            lower_thread_priority();
            let Ok(rd) = fs::read_dir(&cache_dir) else {
                return;
            };
            for entry in rd.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if file_name.starts_with('_') || file_name.ends_with(".tmp") {
                    continue;
                }
                let Some(ext) = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.to_ascii_lowercase())
                else {
                    continue;
                };
                if !matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp") {
                    continue;
                }
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                if meta.len() <= 200_000 {
                    continue;
                }
                let Ok(bytes) = fs::read(&path) else {
                    continue;
                };
                let Some((fmt, w, h)) = image_dimensions_from_bytes(&bytes) else {
                    continue;
                };
                if w <= COVER_MAX_W && h <= COVER_MAX_H && bytes.len() <= 250_000 {
                    continue;
                }

                let stem = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_string();
                let preserve_exact_name =
                    stem.starts_with("local_") || stem.starts_with("custom_");

                if preserve_exact_name {
                    let Ok(img) = image::load_from_memory(&bytes) else {
                        continue;
                    };
                    let resized = if w > COVER_MAX_W || h > COVER_MAX_H {
                        img.resize(COVER_MAX_W, COVER_MAX_H, FilterType::Triangle)
                    } else {
                        img
                    };
                    let new_bytes = match fmt {
                        ImageFormat::Png => {
                            let mut out = Vec::new();
                            if resized
                                .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
                                .is_ok()
                            {
                                Some(out)
                            } else {
                                None
                            }
                        }
                        _ => encode_jpeg(&resized, COVER_JPEG_QUALITY),
                    };
                    if let Some(nb) = new_bytes
                        && nb.len() < bytes.len()
                    {
                        let _ = write_file_atomic(&path, &nb);
                    }
                } else if !stem.is_empty()
                    && let Some((nb, new_ext)) = compress_cover_bytes(&bytes)
                    && nb.len() < bytes.len()
                {
                    let target = cache_dir.join(format!("{stem}.{new_ext}"));
                    if write_file_atomic(&target, &nb).is_ok() && target != path {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{
        COVER_MAX_H, COVER_MAX_W, WALLPAPER_MAX_SIDE, clean_asset_path, compress_cover_bytes,
        compress_wallpaper_bytes,
    };
    use image::{DynamicImage, ImageFormat, RgbImage};
    use std::io::Cursor;
    use std::path::Path;

    fn make_png_bytes(w: u32, h: u32) -> Vec<u8> {
        let mut img = RgbImage::new(w, h);
        for (x, y, px) in img.enumerate_pixels_mut() {
            *px = image::Rgb([(x % 255) as u8, (y % 255) as u8, ((x ^ y) % 255) as u8]);
        }
        let mut out = Vec::new();
        DynamicImage::ImageRgb8(img)
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn clean_asset_path_strips_verbatim_prefixes() {
        assert_eq!(
            clean_asset_path(Path::new(r"\\?\C:\Users\Test\cover.jpg")),
            r"C:\Users\Test\cover.jpg"
        );
        assert_eq!(
            clean_asset_path(Path::new(r"\\?\UNC\server\share\img.png")),
            r"\\server\share\img.png"
        );
        assert_eq!(
            clean_asset_path(Path::new(r"D:\Slate\covers\steam_1.jpg")),
            r"D:\Slate\covers\steam_1.jpg"
        );
    }

    #[test]
    fn compress_cover_resizes_large_image_preserving_aspect_ratio() {
        let src = make_png_bytes(1200, 1800);
        let (out, ext) = compress_cover_bytes(&src).expect("compressed cover");
        assert_eq!(ext, "jpg");
        let decoded = image::load_from_memory(&out).unwrap();
        assert_eq!(decoded.width(), COVER_MAX_W);
        assert_eq!(decoded.height(), COVER_MAX_H);
        assert!(out.len() < src.len());
    }

    #[test]
    fn compress_wallpaper_resizes_oversized_4k_image_to_2560() {
        let src = make_png_bytes(3840, 2160);
        let (out, ext) = compress_wallpaper_bytes(&src, "png").expect("compressed wallpaper");
        assert_eq!(ext, "jpg");
        let decoded = image::load_from_memory(&out).unwrap();
        assert_eq!(decoded.width(), WALLPAPER_MAX_SIDE);
        assert_eq!(decoded.height(), 1440);
        assert!(out.len() < src.len());
    }
}
