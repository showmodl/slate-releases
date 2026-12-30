//! Disk-backed image storage for Slate rich-text notes (`app_data_dir/note-media/`).
//! Images are stored as binary files on disk and referenced in HTML only via `data-slate-img="<id>"`.

use serde::Serialize;
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;

pub const MAX_NOTE_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const ALLOWED_PICK_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif"];
const NOTE_MEDIA_DIR_NAME: &str = "note-media";
const ORPHAN_MIN_AGE_SECS: u64 = 60;

static MEDIA_SEQ: AtomicU64 = AtomicU64::new(1);

pub(crate) use crate::system_app::encode_base64;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteImagePayload {
    pub id: String,
    pub mime: String,
    pub data_base64: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteImageRef {
    pub id: String,
    pub mime: String,
    pub path: String,
    pub mtime_ms: u64,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn note_media_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(NOTE_MEDIA_DIR_NAME);
    Ok(dir)
}

fn normalize_save_ext(raw: &str) -> Result<&'static str, String> {
    match raw.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
        "webp" => Ok("webp"),
        "png" => Ok("png"),
        "jpg" | "jpeg" => Ok("jpg"),
        _ => Err("unsupported_extension".to_string()),
    }
}

fn mime_for_ext(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "webp" => "image/webp",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        _ => "application/octet-stream",
    }
}

pub fn is_valid_media_id(id: &str) -> bool {
    if id.len() < 5 || id.len() > 80 {
        return false;
    }
    if id.contains("..") || id.contains('/') || id.contains('\\') {
        return false;
    }
    if id.bytes().any(|b| b.is_ascii_whitespace() || b.is_ascii_control()) {
        return false;
    }
    let Some((stem, ext)) = id.rsplit_once('.') else {
        return false;
    };
    if stem.is_empty() {
        return false;
    }
    if !stem
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return false;
    }
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "webp" | "png" | "jpg" | "jpeg"
    )
}

fn decode_b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

pub(crate) fn decode_base64_with_limit(input: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let trimmed = input.trim();
    let payload = if let Some(idx) = trimmed.find(";base64,") {
        &trimmed[idx + 8..]
    } else {
        trimmed
    };

    let max_b64_len = (max_bytes / 3 + 1) * 4;
    let mut clean: Vec<u8> = Vec::with_capacity(payload.len().min(max_b64_len));
    for b in payload.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        clean.push(b);
        if clean.len() > max_b64_len {
            return Err("too_large".to_string());
        }
    }

    if clean.is_empty() {
        return Ok(Vec::new());
    }
    if clean.len() % 4 != 0 {
        return Err("invalid_base64".to_string());
    }

    let padding = clean
        .iter()
        .rev()
        .take(2)
        .filter(|&&b| b == b'=')
        .count();
    let est_len = (clean.len() / 4) * 3 - padding;
    if est_len > max_bytes {
        return Err("too_large".to_string());
    }

    let mut out = Vec::with_capacity(est_len);
    for (chunk_idx, chunk) in clean.chunks_exact(4).enumerate() {
        let is_last = chunk_idx + 1 == clean.len() / 4;
        let c0 = decode_b64_val(chunk[0]).ok_or_else(|| "invalid_base64".to_string())?;
        let c1 = decode_b64_val(chunk[1]).ok_or_else(|| "invalid_base64".to_string())?;

        if chunk[2] == b'=' {
            if !is_last || chunk[3] != b'=' {
                return Err("invalid_base64".to_string());
            }
            out.push((c0 << 2) | (c1 >> 4));
        } else if chunk[3] == b'=' {
            if !is_last {
                return Err("invalid_base64".to_string());
            }
            let c2 = decode_b64_val(chunk[2]).ok_or_else(|| "invalid_base64".to_string())?;
            out.push((c0 << 2) | (c1 >> 4));
            out.push(((c1 & 0x0f) << 4) | (c2 >> 2));
        } else {
            let c2 = decode_b64_val(chunk[2]).ok_or_else(|| "invalid_base64".to_string())?;
            let c3 = decode_b64_val(chunk[3]).ok_or_else(|| "invalid_base64".to_string())?;
            out.push((c0 << 2) | (c1 >> 4));
            out.push(((c1 & 0x0f) << 4) | (c2 >> 2));
            out.push(((c2 & 0x03) << 6) | c3);
        }
    }

    if out.len() > max_bytes {
        return Err("too_large".to_string());
    }
    Ok(out)
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    decode_base64_with_limit(input, MAX_NOTE_IMAGE_BYTES)
}

pub(crate) fn save_bytes_atomic(dir: &Path, id: &str, bytes: &[u8]) -> Result<(), String> {
    if !is_valid_media_id(id) {
        return Err("invalid_media_id".to_string());
    }
    if bytes.is_empty() || bytes.len() > MAX_NOTE_IMAGE_BYTES {
        return Err("invalid_size".to_string());
    }
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create media dir: {e}"))?;
    let target = dir.join(id);
    let tmp = dir.join(format!("{id}.tmp"));
    let mut file = File::create(&tmp).map_err(|e| format!("Failed to create temp image: {e}"))?;
    file.write_all(bytes)
        .map_err(|e| format!("Failed to write temp image: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("Failed to sync temp image: {e}"))?;
    drop(file);
    if target.exists() {
        let _ = fs::remove_file(&target);
    }
    fs::rename(&tmp, &target).map_err(|e| format!("Failed to finalize image file: {e}"))?;
    Ok(())
}

fn delete_file_if_exists(dir: &Path, id: &str) -> Result<(), String> {
    if !is_valid_media_id(id) {
        return Err("invalid_media_id".to_string());
    }
    let target = dir.join(id);
    match fs::remove_file(&target) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("Failed to delete image: {err}")),
    }
}

pub fn extract_referenced_media_ids_from_storage(
    storage: &BTreeMap<String, String>,
) -> HashSet<String> {
    const NEEDLE: &[u8] = b"data-slate-img";
    let mut ids = HashSet::new();

    for value in storage.values() {
        let bytes = value.as_bytes();
        if bytes.len() < NEEDLE.len() {
            continue;
        }
        let mut i = 0usize;
        while i + NEEDLE.len() <= bytes.len() {
            if bytes[i..i + NEEDLE.len()].eq_ignore_ascii_case(NEEDLE) {
                let mut j = i + NEEDLE.len();
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b'=' {
                    j += 1;
                    while j < bytes.len()
                        && (bytes[j].is_ascii_whitespace()
                            || bytes[j] == b'\\'
                            || bytes[j] == b'"'
                            || bytes[j] == b'\'')
                    {
                        j += 1;
                    }
                    let start = j;
                    while j < bytes.len()
                        && (bytes[j].is_ascii_alphanumeric()
                            || bytes[j] == b'_'
                            || bytes[j] == b'-'
                            || bytes[j] == b'.')
                    {
                        j += 1;
                    }
                    if j > start {
                        let candidate = &value[start..j];
                        if candidate.starts_with("img_") && is_valid_media_id(candidate) {
                            ids.insert(candidate.to_string());
                        }
                    }
                    i = j;
                    continue;
                }
            }
            i += 1;
        }
    }

    ids
}

pub(crate) fn cleanup_orphaned_media_in_dir(
    dir: &Path,
    referenced_ids: &HashSet<String>,
    min_age: Duration,
) -> Result<usize, String> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(err) => return Err(format!("Failed to read media dir: {err}")),
    };

    let now = SystemTime::now();
    let mut deleted = 0usize;

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.ends_with(".tmp") || !is_valid_media_id(name) || referenced_ids.contains(name) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let Ok(age) = now.duration_since(modified) else {
            continue;
        };
        if age < min_age {
            continue;
        }
        if fs::remove_file(&path).is_ok() {
            deleted += 1;
        }
    }

    Ok(deleted)
}

#[tauri::command]
pub async fn save_note_image(
    app: tauri::AppHandle,
    data_base64: String,
    ext: String,
) -> Result<String, String> {
    let canon_ext = normalize_save_ext(&ext)?;
    let dir = note_media_dir(&app)?;
    let seq = MEDIA_SEQ.fetch_add(1, Ordering::Relaxed);
    let id = format!("img_{}_{}.{}", now_epoch_ms(), seq, canon_ext);

    let id_ret = id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = decode_base64(&data_base64)?;
        save_bytes_atomic(&dir, &id, &bytes)
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(id_ret)
}

#[tauri::command]
pub async fn load_note_image(
    app: tauri::AppHandle,
    id: String,
) -> Result<NoteImageRef, String> {
    let clean_id = id.trim().to_string();
    if !is_valid_media_id(&clean_id) {
        return Err("invalid_media_id".to_string());
    }
    let dir = note_media_dir(&app)?;

    tauri::async_runtime::spawn_blocking(move || {
        let path = dir.join(&clean_id);
        let meta = fs::metadata(&path).map_err(|_| "not_found".to_string())?;
        if !meta.is_file() {
            return Err("not_found".to_string());
        }
        if meta.len() > MAX_NOTE_IMAGE_BYTES as u64 {
            return Err("too_large".to_string());
        }
        let asset = crate::image_cache::asset_ref_for_path(&path)
            .ok_or_else(|| "not_found".to_string())?;
        let ext = clean_id.rsplit_once('.').map(|(_, e)| e).unwrap_or("webp");
        let mime = mime_for_ext(ext).to_string();
        Ok(NoteImageRef {
            id: clean_id,
            mime,
            path: asset.path,
            mtime_ms: asset.mtime_ms,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_note_image(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let clean_id = id.trim().to_string();
    if !is_valid_media_id(&clean_id) {
        return Err("invalid_media_id".to_string());
    }
    let dir = note_media_dir(&app)?;

    tauri::async_runtime::spawn_blocking(move || delete_file_if_exists(&dir, &clean_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cleanup_orphaned_note_media(
    app: tauri::AppHandle,
    referenced_ids: Vec<String>,
) -> Result<usize, String> {
    let dir = note_media_dir(&app)?;
    let referenced: HashSet<String> = referenced_ids
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| is_valid_media_id(s))
        .collect();

    tauri::async_runtime::spawn_blocking(move || {
        cleanup_orphaned_media_in_dir(&dir, &referenced, Duration::from_secs(ORPHAN_MIN_AGE_SECS))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pick_note_image_file(app: tauri::AppHandle) -> Result<Option<NoteImagePayload>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let title = match lang.as_str() {
        "en" => "Insert image",
        "uk" => "Вставити зображення",
        _ => "Вставить изображение",
    };

    let picked = crate::run_on_sta_thread(move || {
        rfd::FileDialog::new()
            .set_title(title)
            .add_filter("Images", ALLOWED_PICK_EXTS)
            .pick_file()
    })
    .await?;

    let Some(path) = picked else {
        return Ok(None);
    };

    tauri::async_runtime::spawn_blocking(move || {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !ALLOWED_PICK_EXTS.contains(&ext.as_str()) {
            return Err("unsupported_extension".to_string());
        }
        let meta = fs::metadata(&path).map_err(|e| format!("Failed to inspect image: {e}"))?;
        if !meta.is_file() {
            return Err("not_found".to_string());
        }
        if meta.len() > MAX_NOTE_IMAGE_BYTES as u64 {
            return Err("too_large".to_string());
        }
        let bytes = fs::read(&path).map_err(|e| format!("Failed to read image: {e}"))?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("image.png")
            .to_string();
        Ok(Some(NoteImagePayload {
            id: name,
            mime: mime_for_ext(&ext).to_string(),
            data_base64: encode_base64(&bytes),
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::{
        cleanup_orphaned_media_in_dir, decode_base64, delete_file_if_exists, encode_base64,
        extract_referenced_media_ids_from_storage, is_valid_media_id, save_bytes_atomic,
    };
    use std::collections::{BTreeMap, HashSet};
    use std::fs;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    #[test]
    fn base64_roundtrip_handles_binary_and_data_uri() {
        assert_eq!(decode_base64("").unwrap(), Vec::<u8>::new());
        for sample in [b"f".as_slice(), b"fo", b"foo", b"Slate"] {
            let encoded = encode_base64(sample);
            assert_eq!(decode_base64(&encoded).unwrap(), sample);
        }
        let all_bytes: Vec<u8> = (0u8..=255u8).collect();
        let encoded_all = encode_base64(&all_bytes);
        assert_eq!(decode_base64(&encoded_all).unwrap(), all_bytes);

        let with_prefix = format!("data:image/webp;base64,{encoded_all}");
        assert_eq!(decode_base64(&with_prefix).unwrap(), all_bytes);

        assert!(decode_base64("abc").is_err());
        assert!(decode_base64("$$$=").is_err());
        assert!(decode_base64("AA==AAAA").is_err());
    }

    #[test]
    fn rejects_path_traversal_and_malformed_media_ids() {
        assert!(!is_valid_media_id("../a.png"));
        assert!(!is_valid_media_id("..\\a.png"));
        assert!(!is_valid_media_id("dir/a.webp"));
        assert!(!is_valid_media_id("dir\\a.webp"));
        assert!(!is_valid_media_id("a..png"));
        assert!(!is_valid_media_id(".png"));
        assert!(!is_valid_media_id("a b.png"));
        assert!(!is_valid_media_id(""));
        let too_long = format!("{}.png", "a".repeat(80));
        assert!(!is_valid_media_id(&too_long));
    }

    #[test]
    fn enforces_allowed_image_extensions() {
        assert!(is_valid_media_id("img_170000_1.webp"));
        assert!(is_valid_media_id("img_170000_2.png"));
        assert!(is_valid_media_id("img-abc_3.jpg"));
        assert!(is_valid_media_id("shot.jpeg"));
        assert!(is_valid_media_id("shot.WEBP"));

        assert!(!is_valid_media_id("img_1.svg"));
        assert!(!is_valid_media_id("img_1.gif"));
        assert!(!is_valid_media_id("img_1.html"));
        assert!(!is_valid_media_id("img_1.exe"));
        assert!(!is_valid_media_id("noext"));
    }

    #[test]
    fn atomic_save_and_delete_roundtrip() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("slate_note_media_test_{unique}"));
        let id = "img_1700000000_1.png";
        let payload = b"\x89PNG\r\n\x1a\ntest";

        save_bytes_atomic(&dir, id, payload).expect("save image");
        assert_eq!(fs::read(dir.join(id)).unwrap(), payload);

        delete_file_if_exists(&dir, id).expect("delete image");
        assert!(!dir.join(id).exists());
        // Deleting an already-absent file succeeds cleanly.
        delete_file_if_exists(&dir, id).expect("idempotent delete");
        assert!(delete_file_if_exists(&dir, "../evil.png").is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extracts_referenced_media_ids_from_raw_and_escaped_json_storage() {
        let mut storage = BTreeMap::new();
        storage.insert(
            "slate_raw".to_string(),
            r#"<img data-slate-img="img_170000_1.webp"> <img data-slate-img='img_170000_2.png'>"#.to_string(),
        );
        storage.insert(
            "slate_json".to_string(),
            r#"{"html":"<img data-slate-img=\"img_170000_3.jpg\">"}"#.to_string(),
        );
        storage.insert(
            "slate_double_json".to_string(),
            r#"{\"html\":\"<img data-slate-img=\\\"img_170000_4.JPEG\\\">\"}"#.to_string(),
        );
        storage.insert(
            "slate_bad".to_string(),
            r#"<img data-slate-img="../evil.png"><img data-slate-img="img_5.svg"><img data-slate-img="not_img_6.png">"#.to_string(),
        );

        let ids = extract_referenced_media_ids_from_storage(&storage);
        assert_eq!(ids.len(), 4);
        assert!(ids.contains("img_170000_1.webp"));
        assert!(ids.contains("img_170000_2.png"));
        assert!(ids.contains("img_170000_3.jpg"));
        assert!(ids.contains("img_170000_4.JPEG"));
    }

    #[test]
    fn cleanup_orphaned_media_respects_references_tmp_and_age() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("slate_note_media_cleanup_{unique}"));
        fs::create_dir_all(&dir).unwrap();

        let keep_id = "img_170000_keep.webp";
        let orphan_id = "img_170000_orphan.png";
        let tmp_name = "img_170000_temp.png.tmp";
        fs::write(dir.join(keep_id), b"keep").unwrap();
        fs::write(dir.join(orphan_id), b"orphan").unwrap();
        fs::write(dir.join(tmp_name), b"tmp").unwrap();

        let mut referenced = HashSet::new();
        referenced.insert(keep_id.to_string());

        // Freshly created orphan must be spared when min_age is 60s.
        assert_eq!(
            cleanup_orphaned_media_in_dir(&dir, &referenced, Duration::from_secs(60)).unwrap(),
            0
        );
        assert!(dir.join(orphan_id).exists());

        // Missing directory returns Ok(0).
        let missing = dir.join("does-not-exist");
        assert_eq!(
            cleanup_orphaned_media_in_dir(&missing, &referenced, Duration::ZERO).unwrap(),
            0
        );

        // With zero min_age, only the unreferenced valid media file is removed.
        assert_eq!(
            cleanup_orphaned_media_in_dir(&dir, &referenced, Duration::ZERO).unwrap(),
            1
        );
        assert!(dir.join(keep_id).exists());
        assert!(!dir.join(orphan_id).exists());
        assert!(dir.join(tmp_name).exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
