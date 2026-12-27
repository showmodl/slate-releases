use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

const SOUNDS_DIR_NAME: &str = "sounds";
pub const MAX_CUSTOM_SOUND_BYTES: u64 = 3 * 1024 * 1024;
const ALLOWED_EXTS: &[&str] = &["mp3", "wav", "ogg", "m4a"];

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomSoundInfo {
    pub id: String,
    pub filename: String,
    pub display_name: String,
    pub mime: String,
    pub size_bytes: u64,
}

fn mime_for_audio_ext(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "ogg" => Some("audio/ogg"),
        "m4a" => Some("audio/mp4"),
        _ => None,
    }
}

fn validate_sound_filename(filename: &str) -> Result<(&str, &'static str), String> {
    let trimmed = filename.trim();
    if trimmed.is_empty()
        || trimmed.len() > 120
        || trimmed.starts_with('.')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains(':')
        || trimmed.contains('\0')
    {
        return Err("Invalid sound filename".to_string());
    }
    let ext = Path::new(trimmed)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = mime_for_audio_ext(&ext)
        .ok_or_else(|| "Supported formats: MP3, WAV, OGG, M4A".to_string())?;
    Ok((trimmed, mime))
}

fn sanitize_stem(raw: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in raw.chars() {
        if ch.is_alphanumeric() {
            out.push(ch);
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
        if out.chars().count() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches(|c| c == '-' || c == '_').to_string();
    if trimmed.is_empty() {
        "sound".to_string()
    } else {
        trimmed
    }
}

fn display_name_from_filename(filename: &str) -> String {
    let stem = Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(filename);
    let pretty = stem.replace(['-', '_'], " ").trim().to_string();
    if pretty.is_empty() {
        filename.to_string()
    } else {
        pretty
    }
}

fn unique_sound_filename(dir: &Path, stem: &str, ext: &str) -> String {
    let first = format!("{stem}.{ext}");
    if !dir.join(&first).exists() {
        return first;
    }
    for i in 2..=9999 {
        let candidate = format!("{stem}-{i}.{ext}");
        if !dir.join(&candidate).exists() {
            return candidate;
        }
    }
    format!("{stem}-copy.{ext}")
}

fn sounds_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = crate::storage::active_data_dir(app)?.join(SOUNDS_DIR_NAME);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create sounds dir: {e}"))?;
    Ok(dir)
}

pub fn import_sound_from_path(sounds_dir: &Path, src_path: &Path) -> Result<CustomSoundInfo, String> {
    if !src_path.is_file() {
        return Err("Audio file not found".to_string());
    }
    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = mime_for_audio_ext(&ext)
        .ok_or_else(|| "Supported formats: MP3, WAV, OGG, M4A".to_string())?;

    let meta = fs::metadata(src_path).map_err(|e| format!("Failed to read audio metadata: {e}"))?;
    if meta.len() == 0 {
        return Err("Audio file is empty".to_string());
    }
    if meta.len() > MAX_CUSTOM_SOUND_BYTES {
        return Err("Audio file exceeds the 3 MB limit".to_string());
    }

    fs::create_dir_all(sounds_dir).map_err(|e| format!("Failed to create sounds dir: {e}"))?;

    let raw_stem = src_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("sound");
    let stem = sanitize_stem(raw_stem);
    let filename = unique_sound_filename(sounds_dir, &stem, &ext);
    let dest = sounds_dir.join(&filename);

    fs::copy(src_path, &dest).map_err(|e| format!("Failed to copy audio file: {e}"))?;

    Ok(CustomSoundInfo {
        id: format!("custom:{filename}"),
        display_name: display_name_from_filename(&filename),
        filename,
        mime: mime.to_string(),
        size_bytes: meta.len(),
    })
}

pub fn list_sounds_in_dir(sounds_dir: &Path) -> Result<Vec<CustomSoundInfo>, String> {
    if !sounds_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let rd = fs::read_dir(sounds_dir).map_err(|e| format!("Failed to read sounds dir: {e}"))?;
    for entry in rd.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Ok((clean, mime)) = validate_sound_filename(name) else {
            continue;
        };
        let size_bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
        if size_bytes == 0 || size_bytes > MAX_CUSTOM_SOUND_BYTES {
            continue;
        }
        out.push(CustomSoundInfo {
            id: format!("custom:{clean}"),
            filename: clean.to_string(),
            display_name: display_name_from_filename(clean),
            mime: mime.to_string(),
            size_bytes,
        });
    }
    out.sort_by(|a, b| {
        a.display_name
            .to_lowercase()
            .cmp(&b.display_name.to_lowercase())
            .then_with(|| a.filename.cmp(&b.filename))
    });
    Ok(out)
}

pub fn read_sound_data_url_in_dir(sounds_dir: &Path, filename: &str) -> Result<String, String> {
    let (clean, mime) = validate_sound_filename(filename)?;
    let path = sounds_dir.join(clean);
    if !path.is_file() {
        return Err("Sound file not found".to_string());
    }
    let meta = fs::metadata(&path).map_err(|e| format!("Failed to read sound metadata: {e}"))?;
    if meta.len() == 0 || meta.len() > MAX_CUSTOM_SOUND_BYTES {
        return Err("Audio file exceeds the 3 MB limit".to_string());
    }
    let bytes = fs::read(&path).map_err(|e| format!("Failed to read sound file: {e}"))?;
    let b64 = crate::system_app::encode_base64(&bytes);
    Ok(format!("data:{mime};base64,{b64}"))
}

pub fn delete_sound_in_dir(sounds_dir: &Path, filename: &str) -> Result<(), String> {
    let (clean, _) = validate_sound_filename(filename)?;
    let path = sounds_dir.join(clean);
    if !path.is_file() {
        return Err("Sound file not found".to_string());
    }
    fs::remove_file(&path).map_err(|e| format!("Failed to delete sound file: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn sounds_pick_and_import(app: tauri::AppHandle) -> Result<Option<CustomSoundInfo>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let (title, filter_label) = match lang.as_str() {
        "uk" => ("Вибрати звук сповіщення", "Аудіофайли"),
        "ru" => ("Выбрать звук уведомления", "Аудиофайлы"),
        _ => ("Choose notification sound", "Audio files"),
    };

    let parent_win = app.get_webview_window("main");
    let picked = crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(
            rfd::FileDialog::new()
                .set_title(title)
                .add_filter(filter_label, ALLOWED_EXTS),
            parent_win.as_ref(),
        )
        .pick_file()
    })
    .await?;

    let Some(src_path) = picked else {
        return Ok(None);
    };

    let dir = sounds_dir(&app)?;
    import_sound_from_path(&dir, &src_path).map(Some)
}

#[tauri::command]
pub fn sounds_list_custom(app: tauri::AppHandle) -> Result<Vec<CustomSoundInfo>, String> {
    let dir = sounds_dir(&app)?;
    list_sounds_in_dir(&dir)
}

#[tauri::command]
pub fn sounds_read_data_url(app: tauri::AppHandle, filename: String) -> Result<String, String> {
    let dir = sounds_dir(&app)?;
    read_sound_data_url_in_dir(&dir, &filename)
}

#[tauri::command]
pub fn sounds_delete_custom(app: tauri::AppHandle, filename: String) -> Result<(), String> {
    let dir = sounds_dir(&app)?;
    delete_sound_in_dir(&dir, &filename)
}

#[cfg(test)]
mod tests {
    use super::{
        MAX_CUSTOM_SOUND_BYTES, delete_sound_in_dir, import_sound_from_path, list_sounds_in_dir,
        read_sound_data_url_in_dir,
    };

    fn make_temp_dir(tag: &str) -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("slate_sounds_{tag}_{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn rejects_unsupported_extensions_and_oversized_files() {
        let base = make_temp_dir("reject");
        let src_dir = base.join("src");
        let sounds = base.join("sounds");
        std::fs::create_dir_all(&src_dir).unwrap();

        let exe_path = src_dir.join("evil.exe");
        let txt_path = src_dir.join("note.txt");
        let big_mp3 = src_dir.join("huge.mp3");
        let empty_wav = src_dir.join("empty.wav");
        std::fs::write(&exe_path, b"MZ123").unwrap();
        std::fs::write(&txt_path, b"hello").unwrap();
        std::fs::write(&empty_wav, b"").unwrap();
        std::fs::write(&big_mp3, vec![0u8; (MAX_CUSTOM_SOUND_BYTES + 1) as usize]).unwrap();

        assert!(import_sound_from_path(&sounds, &exe_path).is_err());
        assert!(import_sound_from_path(&sounds, &txt_path).is_err());
        assert!(import_sound_from_path(&sounds, &empty_wav).is_err());
        assert!(import_sound_from_path(&sounds, &big_mp3).is_err());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn blocks_path_traversal_on_read_and_delete() {
        let base = make_temp_dir("traversal");
        let sounds = base.join("sounds");
        std::fs::create_dir_all(&sounds).unwrap();
        std::fs::write(base.join("secret.mp3"), b"secret").unwrap();

        let bad_names = [
            r"..\secret.mp3",
            "../secret.mp3",
            "sub/a.ogg",
            r"C:\secret.mp3",
            ".hidden.mp3",
            "bad.exe",
        ];
        for name in bad_names {
            assert!(read_sound_data_url_in_dir(&sounds, name).is_err(), "read allowed: {name}");
            assert!(delete_sound_in_dir(&sounds, name).is_err(), "delete allowed: {name}");
        }
        assert!(base.join("secret.mp3").is_file());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn imports_lists_reads_data_url_and_deletes_custom_sound() {
        let base = make_temp_dir("roundtrip");
        let src_dir = base.join("src");
        let sounds = base.join("sounds");
        std::fs::create_dir_all(&src_dir).unwrap();

        let mp3_src = src_dir.join("Soft Chime!.MP3");
        let wav_src = src_dir.join("ping.wav");
        std::fs::write(&mp3_src, b"ID3-TEST").unwrap();
        std::fs::write(&wav_src, b"RIFF-TEST").unwrap();

        let first = import_sound_from_path(&sounds, &mp3_src).unwrap();
        assert_eq!(first.filename, "Soft-Chime.mp3");
        assert_eq!(first.id, "custom:Soft-Chime.mp3");
        assert_eq!(first.mime, "audio/mpeg");
        assert_eq!(first.size_bytes, 8);

        // Duplicate import generates unique suffix without overwriting.
        let dup = import_sound_from_path(&sounds, &mp3_src).unwrap();
        assert_eq!(dup.filename, "Soft-Chime-2.mp3");

        let wav = import_sound_from_path(&sounds, &wav_src).unwrap();
        assert_eq!(wav.mime, "audio/wav");

        let listed = list_sounds_in_dir(&sounds).unwrap();
        assert_eq!(listed.len(), 3);

        let data_url = read_sound_data_url_in_dir(&sounds, &first.filename).unwrap();
        assert!(data_url.starts_with("data:audio/mpeg;base64,"));
        assert!(data_url.ends_with(&crate::system_app::encode_base64(b"ID3-TEST")));

        delete_sound_in_dir(&sounds, &first.filename).unwrap();
        assert!(read_sound_data_url_in_dir(&sounds, &first.filename).is_err());
        let after = list_sounds_in_dir(&sounds).unwrap();
        assert_eq!(after.len(), 2);

        let _ = std::fs::remove_dir_all(&base);
    }
}
