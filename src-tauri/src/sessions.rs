use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    pub id: String,
    pub name: String,
    pub saved_at: String,
    #[serde(default)]
    pub spaces_count: usize,
    #[serde(default)]
    pub widgets_count: usize,
    #[serde(default)]
    pub last_space: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionSnapshotFile {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    saved_at: String,
    #[serde(default)]
    spaces_count: usize,
    #[serde(default)]
    widgets_count: usize,
    #[serde(default)]
    last_space: String,
    #[serde(default)]
    version: String,
    storage: serde_json::Map<String, serde_json::Value>,
}

fn validate_session_id(id: &str) -> Result<&str, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 96 {
        return Err("Некорректный идентификатор сессии".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("Идентификатор сессии содержит недопустимые символы".to_string());
    }
    Ok(trimmed)
}

fn sanitize_filename(name: &str) -> String {
    let mut base = name.trim().to_string();
    for suffix in [".slate.json", ".slate", ".json"] {
        if base.to_ascii_lowercase().ends_with(suffix) {
            let new_len = base.len() - suffix.len();
            base.truncate(new_len);
            break;
        }
    }

    let cleaned: String = base
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            other => other,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    let final_base = if trimmed.is_empty() {
        "slate_session"
    } else {
        trimmed
    };
    format!("{final_base}.slate.json")
}

fn sessions_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("sessions");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn now_unix_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

#[tauri::command]
pub fn list_sessions(app: tauri::AppHandle) -> Result<Vec<SessionMeta>, String> {
    let dir = sessions_dir(&app)?;
    let mut list = Vec::new();

    let entries = fs::read_dir(&dir).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(fname) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !fname.ends_with(".slate.json") {
            continue;
        }
        let fallback_id = fname.trim_end_matches(".slate.json").to_string();
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<SessionSnapshotFile>(&raw) else {
            continue;
        };

        let id = if parsed.id.is_empty() {
            fallback_id
        } else {
            parsed.id
        };
        let name = if parsed.name.trim().is_empty() {
            "Без названия".to_string()
        } else {
            parsed.name
        };

        list.push(SessionMeta {
            id,
            name,
            saved_at: parsed.saved_at,
            spaces_count: parsed.spaces_count,
            widgets_count: parsed.widgets_count,
            last_space: parsed.last_space,
        });
    }

    list.sort_by(|a, b| b.id.cmp(&a.id));
    Ok(list)
}

#[tauri::command]
pub fn save_session_snapshot(
    app: tauri::AppHandle,
    name: String,
    payload_json: String,
) -> Result<SessionMeta, String> {
    let dir = sessions_dir(&app)?;
    let mut parsed: SessionSnapshotFile =
        serde_json::from_str(&payload_json).map_err(|e| format!("Некорректные данные сессии: {e}"))?;

    let mut ms = now_unix_ms();
    let mut id = format!("session_{ms}");
    while dir.join(format!("{id}.slate.json")).exists() {
        ms += 1;
        id = format!("session_{ms}");
    }

    let display_name = {
        let t = name.trim();
        if t.is_empty() {
            parsed.name.trim().to_string()
        } else {
            t.to_string()
        }
    };
    let final_name = if display_name.is_empty() {
        "Сессия Slate".to_string()
    } else {
        display_name
    };

    parsed.id = id.clone();
    parsed.name = final_name.clone();
    if parsed.version.is_empty() {
        parsed.version = "1.1.0".to_string();
    }

    let meta = SessionMeta {
        id: parsed.id.clone(),
        name: final_name,
        saved_at: parsed.saved_at.clone(),
        spaces_count: parsed.spaces_count,
        widgets_count: parsed.widgets_count,
        last_space: parsed.last_space.clone(),
    };

    let out_json = serde_json::to_string_pretty(&parsed).map_err(|e| e.to_string())?;
    fs::write(dir.join(format!("{id}.slate.json")), out_json).map_err(|e| e.to_string())?;
    Ok(meta)
}

#[tauri::command]
pub fn load_session_snapshot(app: tauri::AppHandle, id: String) -> Result<String, String> {
    let safe_id = validate_session_id(&id)?;
    let path = sessions_dir(&app)?.join(format!("{safe_id}.slate.json"));
    let raw = fs::read_to_string(&path).map_err(|e| format!("Не удалось прочитать сохранение: {e}"))?;
    let parsed: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("Файл сохранения повреждён: {e}"))?;
    if !parsed.is_object() {
        return Err("Некорректный формат файла сессии".to_string());
    }
    Ok(raw)
}

#[tauri::command]
pub fn delete_session_snapshot(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let safe_id = validate_session_id(&id)?;
    let path = sessions_dir(&app)?.join(format!("{safe_id}.slate.json"));
    if path.exists() {
        fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn export_session_to_file(
    default_name: String,
    payload_json: String,
) -> Result<Option<String>, String> {
    let parsed: serde_json::Value =
        serde_json::from_str(&payload_json).map_err(|e| format!("Некорректный JSON сессии: {e}"))?;
    if !parsed.is_object() {
        return Err("Ожидался JSON-объект сессии".to_string());
    }
    let pretty = serde_json::to_string_pretty(&parsed).map_err(|e| e.to_string())?;
    let file_name = sanitize_filename(&default_name);

    let picked = crate::run_on_sta_thread(move || {
        rfd::FileDialog::new()
            .set_title("Экспорт сессии Slate")
            .add_filter("Slate Session", &["slate", "json"])
            .set_file_name(&file_name)
            .save_file()
    })
    .await?;

    let Some(path) = picked else {
        return Ok(None);
    };
    fs::write(&path, pretty).map_err(|e| e.to_string())?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn import_session_from_file() -> Result<Option<String>, String> {
    let picked = crate::run_on_sta_thread(|| {
        rfd::FileDialog::new()
            .set_title("Импорт сессии Slate")
            .add_filter("Slate Session", &["slate", "json"])
            .pick_file()
    })
    .await?;

    let Some(path) = picked else {
        return Ok(None);
    };
    let raw = fs::read_to_string(&path).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    let parsed: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("Файл не является корректным JSON: {e}"))?;
    if !parsed.is_object() {
        return Err("Файл не содержит объект сессии Slate".to_string());
    }
    Ok(Some(raw))
}

#[cfg(test)]
mod tests {
    use super::{sanitize_filename, validate_session_id};

    #[test]
    fn validates_safe_session_ids() {
        assert_eq!(validate_session_id("session_1735000000123"), Ok("session_1735000000123"));
        assert_eq!(validate_session_id("work-slot_1"), Ok("work-slot_1"));
    }

    #[test]
    fn rejects_path_traversal_and_bad_ids() {
        assert!(validate_session_id("").is_err());
        assert!(validate_session_id("../secret").is_err());
        assert!(validate_session_id("a/b").is_err());
        assert!(validate_session_id(r"a\b").is_err());
        assert!(validate_session_id("session.slate").is_err());
    }

    #[test]
    fn sanitizes_export_filenames() {
        assert_eq!(sanitize_filename("Работа: тест/1"), "Работа_ тест_1.slate.json");
        assert_eq!(sanitize_filename("my.slate.json"), "my.slate.json");
        assert_eq!(sanitize_filename("   "), "slate_session.slate.json");
    }
}
