use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

const CONFIG_FILE_NAME: &str = "storage-config.json";
const DATA_FILE_NAME: &str = "slate-data.json";
const CORRUPT_BAK_NAME: &str = "slate-data.corrupt.bak";
const BACKUPS_DIR_NAME: &str = "backups";
const DAILY_BACKUP_PREFIX: &str = "slate-backup-";
const DAILY_BACKUP_SUFFIX: &str = ".json";
const PRE_RESTORE_PREFIX: &str = "pre-restore-";
const PRE_280_BACKUP_NAME: &str = "storage.pre-2.8.0.bak.json";
const SPACES_V2_KEY: &str = "slate_spaces_v2";
const SCHEMA_VERSION: u32 = 1;
const MAX_DAILY_BACKUPS: usize = 7;

static STORAGE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn lock_storage() -> std::sync::MutexGuard<'static, ()> {
    STORAGE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct StorageConfig {
    #[serde(default)]
    custom_data_dir: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SlateDataFile {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub updated_at_ms: u64,
    #[serde(default)]
    pub entries: HashMap<String, String>,
}

fn default_schema_version() -> u32 {
    SCHEMA_VERSION
}

#[derive(Clone, Debug, Serialize)]
pub struct StorageLoadResult {
    pub data_dir: String,
    pub is_custom_dir: bool,
    pub exists: bool,
    pub updated_at_ms: u64,
    pub entries: HashMap<String, String>,
    pub file_size_bytes: u64,
    pub backup_count: usize,
    pub last_backup_date: Option<String>,
    pub recovered_from_backup: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct StorageStats {
    pub file_size_bytes: u64,
    pub backup_count: usize,
    pub last_backup_date: Option<String>,
    pub updated_at_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct BackupEntry {
    pub filename: String,
    pub date: String,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct DirInspectResult {
    pub has_existing_data: bool,
    pub updated_at_ms: u64,
    pub entry_count: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct StorageDiagnostics {
    pub data_dir: String,
    pub is_custom_dir: bool,
    pub file_size_bytes: u64,
    pub backup_count: usize,
    pub last_backup_date: Option<String>,
}

pub fn get_storage_diagnostics(app: &tauri::AppHandle) -> StorageDiagnostics {
    let _guard = lock_storage();
    let Ok((dir, is_custom_dir)) = resolve_active_dir(app) else {
        return StorageDiagnostics {
            data_dir: String::new(),
            is_custom_dir: false,
            file_size_bytes: 0,
            backup_count: 0,
            last_backup_date: None,
        };
    };
    let path = data_file_path(&dir);
    let file_size_bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let (backup_count, last_backup_date) = backup_summary(&dir);
    StorageDiagnostics {
        data_dir: dir.to_string_lossy().into_owned(),
        is_custom_dir,
        file_size_bytes,
        backup_count,
        last_backup_date,
    }
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct WinSystemTime {
    w_year: u16,
    w_month: u16,
    w_day_of_week: u16,
    w_day: u16,
    w_hour: u16,
    w_minute: u16,
    w_second: u16,
    w_milliseconds: u16,
}

#[cfg(target_os = "windows")]
unsafe extern "system" {
    fn GetLocalTime(lp_system_time: *mut WinSystemTime);
}

fn local_date_and_stamp() -> (String, String) {
    #[cfg(target_os = "windows")]
    {
        let mut st = WinSystemTime {
            w_year: 2026,
            w_month: 1,
            w_day_of_week: 0,
            w_day: 1,
            w_hour: 0,
            w_minute: 0,
            w_second: 0,
            w_milliseconds: 0,
        };
        unsafe {
            GetLocalTime(&mut st);
        }
        let date = format!("{:04}-{:02}-{:02}", st.w_year, st.w_month, st.w_day);
        let stamp = format!(
            "{:04}-{:02}-{:02}-{:02}{:02}{:02}",
            st.w_year, st.w_month, st.w_day, st.w_hour, st.w_minute, st.w_second
        );
        (date, stamp)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let days = (secs / 86_400) as i64;
        let z = days + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z.rem_euclid(146_097) as u64;
        let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
        let y = yoe as i64 + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = if mp < 10 { mp + 3 } else { mp - 9 };
        let year = if m <= 2 { y + 1 } else { y };
        let tod = secs % 86_400;
        let h = tod / 3600;
        let min = (tod % 3600) / 60;
        let s = tod % 60;
        let date = format!("{year:04}-{m:02}-{d:02}");
        let stamp = format!("{year:04}-{m:02}-{d:02}-{h:02}{min:02}{s:02}");
        (date, stamp)
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn is_valid_date_key(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 10 {
        return false;
    }
    bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[0..4].iter().all(|b| b.is_ascii_digit())
        && bytes[5..7].iter().all(|b| b.is_ascii_digit())
        && bytes[8..10].iter().all(|b| b.is_ascii_digit())
}

fn extract_daily_backup_date(filename: &str) -> Option<&str> {
    let rest = filename.strip_prefix(DAILY_BACKUP_PREFIX)?;
    let date = rest.strip_suffix(DAILY_BACKUP_SUFFIX)?;
    if is_valid_date_key(date) {
        Some(date)
    } else {
        None
    }
}

fn validate_backup_filename(filename: &str) -> Result<String, String> {
    let trimmed = filename.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains(':')
        || trimmed.contains('\0')
    {
        return Err("Invalid backup filename".to_string());
    }
    if extract_daily_backup_date(trimmed).is_none() {
        return Err("Invalid backup filename format".to_string());
    }
    Ok(trimmed.to_string())
}

fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<u64, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create dir: {e}"))?;
    }
    let tmp_name = format!(
        "{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("slate-data.json")
    );
    let tmp_path = path.with_file_name(tmp_name);

    {
        let mut file =
            fs::File::create(&tmp_path).map_err(|e| format!("Failed to create temp file: {e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("Failed to write temp file: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("Failed to sync temp file: {e}"))?;
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        use windows::core::PCWSTR;

        let src_w: Vec<u16> = tmp_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let dst_w: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let move_res = unsafe {
            MoveFileExW(
                PCWSTR(src_w.as_ptr()),
                PCWSTR(dst_w.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if let Err(err) = move_res {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed to replace file atomically: {err}"));
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Err(err) = fs::rename(&tmp_path, path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed to rename temp file: {err}"));
        }
    }

    Ok(bytes.len() as u64)
}

pub fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<u64, String> {
    let bytes = serde_json::to_vec(value).map_err(|e| format!("Failed to serialize JSON: {e}"))?;
    atomic_write_bytes(path, &bytes)
}

fn read_data_file(path: &Path) -> Result<SlateDataFile, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("Failed to read data file: {e}"))?;
    let parsed: SlateDataFile =
        serde_json::from_str(&raw).map_err(|e| format!("Invalid data JSON: {e}"))?;
    if parsed.schema_version == 0 || parsed.schema_version > SCHEMA_VERSION {
        return Err("Unsupported storage schema version".to_string());
    }
    Ok(parsed)
}

fn backups_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(BACKUPS_DIR_NAME)
}

fn data_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join(DATA_FILE_NAME)
}

pub fn list_backups_in_dir(data_dir: &Path) -> Result<Vec<BackupEntry>, String> {
    let bdir = backups_dir(data_dir);
    if !bdir.is_dir() {
        return Ok(Vec::new());
    }
    let mut entries = Vec::new();
    let rd = fs::read_dir(&bdir).map_err(|e| format!("Failed to read backups dir: {e}"))?;
    for item in rd.flatten() {
        let path = item.path();
        if !path.is_file() {
            continue;
        }
        let Some(fname) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Some(date) = extract_daily_backup_date(fname) else {
            continue;
        };
        let size_bytes = item.metadata().map(|m| m.len()).unwrap_or(0);
        entries.push(BackupEntry {
            filename: fname.to_string(),
            date: date.to_string(),
            size_bytes,
        });
    }
    entries.sort_by(|a, b| b.date.cmp(&a.date).then_with(|| b.filename.cmp(&a.filename)));
    Ok(entries)
}

fn prune_daily_backups(data_dir: &Path, keep: usize) {
    if let Ok(list) = list_backups_in_dir(data_dir) {
        let bdir = backups_dir(data_dir);
        for old in list.into_iter().skip(keep) {
            let _ = fs::remove_file(bdir.join(old.filename));
        }
    }
}

pub fn ensure_daily_backup_in_dir(
    data_dir: &Path,
    data: &SlateDataFile,
    today_date: &str,
) -> Result<(), String> {
    let bdir = backups_dir(data_dir);
    fs::create_dir_all(&bdir).map_err(|e| format!("Failed to create backups dir: {e}"))?;
    let target = bdir.join(format!("{DAILY_BACKUP_PREFIX}{today_date}{DAILY_BACKUP_SUFFIX}"));
    if !target.exists() {
        atomic_write_json(&target, data)?;
    }
    prune_daily_backups(data_dir, MAX_DAILY_BACKUPS);
    Ok(())
}

fn backup_summary(data_dir: &Path) -> (usize, Option<String>) {
    match list_backups_in_dir(data_dir) {
        Ok(list) => {
            let count = list.len();
            let last = list.first().map(|b| b.date.clone());
            (count, last)
        }
        Err(_) => (0, None),
    }
}

pub fn ensure_pre_280_backup_in_dir(data_dir: &Path) -> Result<bool, String> {
    let bdir = backups_dir(data_dir);
    let target = bdir.join(PRE_280_BACKUP_NAME);
    if target.exists() {
        return Ok(false);
    }
    let current = data_file_path(data_dir);
    if !current.is_file() {
        return Ok(false);
    }
    fs::create_dir_all(&bdir).map_err(|e| format!("Failed to create backups dir: {e}"))?;
    let tmp = bdir.join(format!("{PRE_280_BACKUP_NAME}.tmp"));
    fs::copy(&current, &tmp).map_err(|e| format!("Failed to stage pre-2.8.0 backup: {e}"))?;
    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed to finalize pre-2.8.0 backup: {e}"));
    }
    Ok(true)
}

pub fn save_to_dir(
    data_dir: &Path,
    entries: HashMap<String, String>,
    updated_at_ms: u64,
    today_date: &str,
) -> Result<StorageStats, String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("Failed to create data dir: {e}"))?;
    fs::create_dir_all(backups_dir(data_dir))
        .map_err(|e| format!("Failed to create backups dir: {e}"))?;

    if entries.contains_key(SPACES_V2_KEY) && !backups_dir(data_dir).join(PRE_280_BACKUP_NAME).exists() {
        let current = data_file_path(data_dir);
        if current.is_file()
            && let Ok(existing) = read_data_file(&current)
            && !existing.entries.contains_key(SPACES_V2_KEY)
        {
            let _ = ensure_pre_280_backup_in_dir(data_dir);
        }
    }

    let ts = if updated_at_ms > 0 {
        updated_at_ms
    } else {
        now_epoch_ms()
    };
    let payload = SlateDataFile {
        schema_version: SCHEMA_VERSION,
        updated_at_ms: ts,
        entries,
    };
    let file_size_bytes = atomic_write_json(&data_file_path(data_dir), &payload)?;
    ensure_daily_backup_in_dir(data_dir, &payload, today_date)?;
    let (backup_count, last_backup_date) = backup_summary(data_dir);

    Ok(StorageStats {
        file_size_bytes,
        backup_count,
        last_backup_date,
        updated_at_ms: ts,
    })
}

pub fn load_from_dir(data_dir: &Path, is_custom_dir: bool) -> Result<StorageLoadResult, String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("Failed to create data dir: {e}"))?;
    fs::create_dir_all(backups_dir(data_dir))
        .map_err(|e| format!("Failed to create backups dir: {e}"))?;

    let path = data_file_path(data_dir);
    let dir_str = data_dir.to_string_lossy().into_owned();

    if !path.exists() {
        let (backup_count, last_backup_date) = backup_summary(data_dir);
        return Ok(StorageLoadResult {
            data_dir: dir_str,
            is_custom_dir,
            exists: false,
            updated_at_ms: 0,
            entries: HashMap::new(),
            file_size_bytes: 0,
            backup_count,
            last_backup_date,
            recovered_from_backup: false,
        });
    }

    match read_data_file(&path) {
        Ok(data) => {
            let file_size_bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            let (backup_count, last_backup_date) = backup_summary(data_dir);
            Ok(StorageLoadResult {
                data_dir: dir_str,
                is_custom_dir,
                exists: true,
                updated_at_ms: data.updated_at_ms,
                entries: data.entries,
                file_size_bytes,
                backup_count,
                last_backup_date,
                recovered_from_backup: false,
            })
        }
        Err(_) => {
            // Preserve corrupted file for inspection before restoring latest valid backup.
            let _ = fs::copy(&path, data_dir.join(CORRUPT_BAK_NAME));
            let bdir = backups_dir(data_dir);
            let list = list_backups_in_dir(data_dir).unwrap_or_default();
            for entry in &list {
                let bpath = bdir.join(&entry.filename);
                if let Ok(recovered) = read_data_file(&bpath) {
                    let file_size_bytes = atomic_write_json(&path, &recovered).unwrap_or(0);
                    let (backup_count, last_backup_date) = backup_summary(data_dir);
                    return Ok(StorageLoadResult {
                        data_dir: dir_str,
                        is_custom_dir,
                        exists: true,
                        updated_at_ms: recovered.updated_at_ms,
                        entries: recovered.entries,
                        file_size_bytes,
                        backup_count,
                        last_backup_date,
                        recovered_from_backup: true,
                    });
                }
            }
            let (backup_count, last_backup_date) = backup_summary(data_dir);
            Ok(StorageLoadResult {
                data_dir: dir_str,
                is_custom_dir,
                exists: false,
                updated_at_ms: 0,
                entries: HashMap::new(),
                file_size_bytes: 0,
                backup_count,
                last_backup_date,
                recovered_from_backup: false,
            })
        }
    }
}

pub fn restore_backup_in_dir(
    data_dir: &Path,
    filename: &str,
    now_stamp: &str,
) -> Result<HashMap<String, String>, String> {
    let clean = validate_backup_filename(filename)?;
    let bdir = backups_dir(data_dir);
    let target_backup = bdir.join(&clean);
    if !target_backup.is_file() {
        return Err("Backup file not found".to_string());
    }

    let restored = read_data_file(&target_backup)?;
    let current_path = data_file_path(data_dir);
    if current_path.is_file() {
        fs::create_dir_all(&bdir).map_err(|e| format!("Failed to create backups dir: {e}"))?;
        let safety_path = bdir.join(format!("{PRE_RESTORE_PREFIX}{now_stamp}.json"));
        let _ = fs::copy(&current_path, &safety_path);
    }

    let updated = SlateDataFile {
        schema_version: SCHEMA_VERSION,
        updated_at_ms: now_epoch_ms(),
        entries: restored.entries.clone(),
    };
    atomic_write_json(&current_path, &updated)?;
    Ok(restored.entries)
}

pub fn inspect_dir(dir: &Path) -> DirInspectResult {
    let path = data_file_path(dir);
    if !path.is_file() {
        return DirInspectResult {
            has_existing_data: false,
            updated_at_ms: 0,
            entry_count: 0,
        };
    }
    match read_data_file(&path) {
        Ok(data) => DirInspectResult {
            has_existing_data: true,
            updated_at_ms: data.updated_at_ms,
            entry_count: data.entries.len(),
        },
        Err(_) => DirInspectResult {
            has_existing_data: false,
            updated_at_ms: 0,
            entry_count: 0,
        },
    }
}

fn config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let app_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app_data_dir: {e}"))?;
    fs::create_dir_all(&app_dir).map_err(|e| format!("Failed to create app_data_dir: {e}"))?;
    Ok(app_dir.join(CONFIG_FILE_NAME))
}

fn default_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let app_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app_data_dir: {e}"))?;
    Ok(app_dir.join("data"))
}

fn read_config(app: &tauri::AppHandle) -> StorageConfig {
    let Ok(path) = config_path(app) else {
        return StorageConfig::default();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return StorageConfig::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn write_config(app: &tauri::AppHandle, cfg: &StorageConfig) -> Result<(), String> {
    let path = config_path(app)?;
    atomic_write_json(&path, cfg).map(|_| ())
}

fn resolve_active_dir(app: &tauri::AppHandle) -> Result<(PathBuf, bool), String> {
    let cfg = read_config(app);
    if let Some(custom) = cfg.custom_data_dir.as_deref().map(str::trim)
        && !custom.is_empty()
    {
        return Ok((PathBuf::from(custom), true));
    }
    Ok((default_data_dir(app)?, false))
}

pub fn active_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let _guard = lock_storage();
    let (dir, _) = resolve_active_dir(app)?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create data dir: {e}"))?;
    Ok(dir)
}

/// Checks whether a path has an explicit root/drive prefix and that root currently exists.
/// Relative paths or paths on disconnected drives return `false`.
pub(crate) fn path_root_exists(path: &Path) -> bool {
    use std::path::Component;
    let mut root = PathBuf::new();
    let mut has_root_or_prefix = false;
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => {
                root.push(p.as_os_str());
                has_root_or_prefix = true;
            }
            Component::RootDir => {
                root.push(comp.as_os_str());
                has_root_or_prefix = true;
                break;
            }
            _ => break,
        }
    }
    if !has_root_or_prefix {
        return false;
    }
    root.exists()
}

/// Safely prepares an export directory without touching Slate's internal storage paths.
/// Returns `(resolved_dir, fell_back)` where `fell_back == true` if `requested` could not be
/// used (missing/disconnected drive, relative path, or creation error) and `fallback` was used.
pub fn prepare_export_dir(requested: Option<&str>, fallback: &Path) -> Result<(PathBuf, bool), String> {
    if let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(raw);
        if path_root_exists(&candidate) && fs::create_dir_all(&candidate).is_ok() {
            return Ok((candidate, false));
        }
        fs::create_dir_all(fallback).map_err(|e| format!("Failed to create fallback export dir: {e}"))?;
        return Ok((fallback.to_path_buf(), true));
    }
    fs::create_dir_all(fallback).map_err(|e| format!("Failed to create export dir: {e}"))?;
    Ok((fallback.to_path_buf(), false))
}

#[tauri::command]
pub fn storage_load(app: tauri::AppHandle) -> Result<StorageLoadResult, String> {
    let _guard = lock_storage();
    let (dir, is_custom) = resolve_active_dir(&app)?;
    load_from_dir(&dir, is_custom)
}

#[tauri::command]
pub fn storage_save(
    app: tauri::AppHandle,
    entries: HashMap<String, String>,
    updated_at_ms: u64,
) -> Result<StorageStats, String> {
    let _suspend_guard = crate::power_mem::acquire_suspend_blocker("storage_save");
    let _guard = lock_storage();
    let (dir, _) = resolve_active_dir(&app)?;
    let (today, _) = local_date_and_stamp();
    save_to_dir(&dir, entries, updated_at_ms, &today)
}

#[tauri::command]
pub fn storage_ensure_pre_280_backup(app: tauri::AppHandle) -> Result<bool, String> {
    let _guard = lock_storage();
    let (dir, _) = resolve_active_dir(&app)?;
    ensure_pre_280_backup_in_dir(&dir)
}

#[tauri::command]
pub fn storage_list_backups(app: tauri::AppHandle) -> Result<Vec<BackupEntry>, String> {
    let _guard = lock_storage();
    let (dir, _) = resolve_active_dir(&app)?;
    list_backups_in_dir(&dir)
}

#[tauri::command]
pub fn storage_restore_backup(
    app: tauri::AppHandle,
    filename: String,
) -> Result<HashMap<String, String>, String> {
    let _suspend_guard = crate::power_mem::acquire_suspend_blocker("storage_restore");
    let _guard = lock_storage();
    let (dir, _) = resolve_active_dir(&app)?;
    let (_, stamp) = local_date_and_stamp();
    restore_backup_in_dir(&dir, &filename, &stamp)
}

#[tauri::command]
pub fn storage_set_data_dir(
    app: tauri::AppHandle,
    new_dir: Option<String>,
    copy_existing: bool,
) -> Result<StorageLoadResult, String> {
    let _guard = lock_storage();
    let (cur_dir, _) = resolve_active_dir(&app)?;
    let cur_file = data_file_path(&cur_dir);
    let (today, _) = local_date_and_stamp();

    let (target_dir, is_custom) = match new_dir.as_deref().map(str::trim) {
        Some(raw) if !raw.is_empty() => (PathBuf::from(raw), true),
        _ => (default_data_dir(&app)?, false),
    };

    fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Failed to create target data dir: {e}"))?;
    fs::create_dir_all(backups_dir(&target_dir))
        .map_err(|e| format!("Failed to create target backups dir: {e}"))?;

    let target_has_valid = inspect_dir(&target_dir).has_existing_data;
    let should_copy = !is_custom || copy_existing || !target_has_valid;

    if should_copy && cur_dir != target_dir && cur_file.is_file() {
        if let Ok(cur_data) = read_data_file(&cur_file) {
            let _ = save_to_dir(&target_dir, cur_data.entries, cur_data.updated_at_ms, &today)?;
        }
    }

    let cfg = StorageConfig {
        custom_data_dir: if is_custom {
            Some(target_dir.to_string_lossy().into_owned())
        } else {
            None
        },
    };
    write_config(&app, &cfg)?;

    load_from_dir(&target_dir, is_custom)
}

#[tauri::command]
pub async fn storage_pick_data_dir(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let title = match lang.as_str() {
        "en" => "Choose Slate data folder",
        "uk" => "Оберіть папку даних Slate",
        _ => "Выберите папку данных Slate",
    };
    let parent_win = app.get_webview_window("main");
    crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(rfd::FileDialog::new().set_title(title), parent_win.as_ref())
            .pick_folder()
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub fn storage_inspect_dir(path: String) -> Result<DirInspectResult, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Empty path".to_string());
    }
    Ok(inspect_dir(Path::new(trimmed)))
}

#[tauri::command]
pub fn storage_open_data_dir(app: tauri::AppHandle) -> Result<(), String> {
    let _guard = lock_storage();
    let (dir, _) = resolve_active_dir(&app)?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create data dir: {e}"))?;
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("Failed to open data folder: {e}"))?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = dir;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "slate_storage_test_{label}_{}_{}",
            std::process::id(),
            now_epoch_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn atomic_write_and_read_roundtrip() {
        let dir = make_temp_dir("roundtrip");
        let mut entries = HashMap::new();
        entries.insert("slate_habits_v1".to_string(), "{\"version\":2}".to_string());
        entries.insert("slate_links_v1".to_string(), "[]".to_string());

        let stats = save_to_dir(&dir, entries.clone(), 123_456, "2026-12-27").unwrap();
        assert!(stats.file_size_bytes > 0);
        assert_eq!(stats.backup_count, 1);
        assert_eq!(stats.last_backup_date.as_deref(), Some("2026-12-27"));

        // Ensure no leftover .tmp files exist.
        let has_tmp = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().ends_with(".tmp"));
        assert!(!has_tmp);

        let loaded = load_from_dir(&dir, false).unwrap();
        assert!(loaded.exists);
        assert!(!loaded.recovered_from_backup);
        assert_eq!(loaded.updated_at_ms, 123_456);
        assert_eq!(loaded.entries, entries);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn daily_backup_rotation_keeps_seven_newest() {
        let dir = make_temp_dir("rotation");
        let mut entries = HashMap::new();
        entries.insert("slate_test".to_string(), "ok".to_string());

        for day in 1..=9 {
            let date = format!("2026-12-{day:02}");
            save_to_dir(&dir, entries.clone(), day as u64 * 1000, &date).unwrap();
        }

        let list = list_backups_in_dir(&dir).unwrap();
        assert_eq!(list.len(), 7);
        assert_eq!(list[0].date, "2026-12-09");
        assert_eq!(list[6].date, "2026-12-03");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_backup_rejects_path_traversal() {
        let dir = make_temp_dir("traversal");
        for bad in [
            "..\\secret.json",
            "../secret.json",
            "sub/slate-backup-2026-12-01.json",
            "C:\\slate-backup-2026-12-01.json",
            "",
            "pre-restore-2026-12-01-120000.json",
        ] {
            let res = restore_backup_in_dir(&dir, bad, "2026-12-27-140000");
            assert!(res.is_err(), "expected Err for {bad:?}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_recovers_from_latest_valid_backup_when_corrupted() {
        let dir = make_temp_dir("recover");
        let mut entries = HashMap::new();
        entries.insert("slate_schedule_v1".to_string(), "{\"v\":1}".to_string());
        save_to_dir(&dir, entries.clone(), 555_000, "2026-12-26").unwrap();

        let mut newer = entries.clone();
        newer.insert("slate_note".to_string(), "latest".to_string());
        save_to_dir(&dir, newer.clone(), 666_000, "2026-12-27").unwrap();

        // Corrupt main file.
        fs::write(data_file_path(&dir), "{broken-json").unwrap();

        let loaded = load_from_dir(&dir, false).unwrap();
        assert!(loaded.exists);
        assert!(loaded.recovered_from_backup);
        assert_eq!(loaded.entries, newer);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_backup_saves_pre_restore_snapshot() {
        let dir = make_temp_dir("prerestore");
        let mut old_entries = HashMap::new();
        old_entries.insert("slate_k".to_string(), "old".to_string());
        save_to_dir(&dir, old_entries.clone(), 100, "2026-12-25").unwrap();

        let mut cur_entries = HashMap::new();
        cur_entries.insert("slate_k".to_string(), "cur".to_string());
        save_to_dir(&dir, cur_entries, 200, "2026-12-27").unwrap();

        let restored = restore_backup_in_dir(
            &dir,
            "slate-backup-2026-12-25.json",
            "2026-12-27-143000",
        )
        .unwrap();
        assert_eq!(restored, old_entries);
        assert!(backups_dir(&dir)
            .join("pre-restore-2026-12-27-143000.json")
            .is_file());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prepare_export_dir_creates_missing_subfolder_on_existing_drive() {
        let root = make_temp_dir("export_ok");
        let target = root.join("nested").join("Drop Studio");
        let fallback = root.join("fallback");

        let (resolved, fell_back) =
            prepare_export_dir(Some(&target.to_string_lossy()), &fallback).unwrap();
        assert!(!fell_back);
        assert_eq!(resolved, target);
        assert!(target.is_dir());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn prepare_export_dir_falls_back_on_unavailable_drive_or_relative() {
        let root = make_temp_dir("export_fb");
        let fallback = root.join("fallback");

        let (rel_resolved, rel_fell_back) =
            prepare_export_dir(Some(r"relative\folder"), &fallback).unwrap();
        assert!(rel_fell_back);
        assert_eq!(rel_resolved, fallback);
        assert!(fallback.is_dir());

        let missing_drive = ('Q'..='Z')
            .map(|ch| format!(r"{ch}:\SlateTestMissing\Drop Studio"))
            .find(|p| !path_root_exists(Path::new(p)));
        if let Some(bad_path) = missing_drive {
            let (drv_resolved, drv_fell_back) =
                prepare_export_dir(Some(&bad_path), &fallback).unwrap();
            assert!(drv_fell_back);
            assert_eq!(drv_resolved, fallback);
            assert!(fallback.is_dir());
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn prepare_export_dir_none_uses_fallback_without_fallback_flag() {
        let root = make_temp_dir("export_none");
        let fallback = root.join("default_export");

        let (resolved, fell_back) = prepare_export_dir(None, &fallback).unwrap();
        assert!(!fell_back);
        assert_eq!(resolved, fallback);
        assert!(fallback.is_dir());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn pre_280_backup_is_created_once_and_idempotent() {
        let dir = make_temp_dir("pre_280_bak");

        // Fresh empty directory -> no backup created.
        assert_eq!(ensure_pre_280_backup_in_dir(&dir).unwrap(), false);
        let bak_path = backups_dir(&dir).join(PRE_280_BACKUP_NAME);
        assert!(!bak_path.exists());

        // Seed legacy v2.7 data without slate_spaces_v2.
        let mut legacy = HashMap::new();
        legacy.insert("slate_last_workspace".to_string(), "study".to_string());
        save_to_dir(&dir, legacy, 1000, "2026-12-28").unwrap();
        let original_bytes = fs::read(data_file_path(&dir)).unwrap();

        // First call creates the pre-2.8.0 backup.
        assert_eq!(ensure_pre_280_backup_in_dir(&dir).unwrap(), true);
        assert!(bak_path.is_file());
        assert_eq!(fs::read(&bak_path).unwrap(), original_bytes);

        // Mutating slate-data.json and calling again MUST NOT overwrite the backup.
        let mut upgraded = HashMap::new();
        upgraded.insert("slate_last_workspace".to_string(), "work".to_string());
        upgraded.insert(
            SPACES_V2_KEY.to_string(),
            r#"{"version":2,"spaces":[{"id":"games","name":"","nameKey":"spaces.games","icon":"gamepad","widgets":["games"]}]}"#.to_string(),
        );
        save_to_dir(&dir, upgraded, 2000, "2026-12-29").unwrap();
        assert_eq!(ensure_pre_280_backup_in_dir(&dir).unwrap(), false);
        assert_eq!(fs::read(&bak_path).unwrap(), original_bytes);

        // Also test automatic pre-2.8.0 backup inside save_to_dir when migrating directly.
        let dir2 = make_temp_dir("pre_280_auto");
        let mut legacy2 = HashMap::new();
        legacy2.insert("slate_last_workspace".to_string(), "games".to_string());
        save_to_dir(&dir2, legacy2, 1000, "2026-12-28").unwrap();
        let orig2 = fs::read(data_file_path(&dir2)).unwrap();

        let mut migrated2 = HashMap::new();
        migrated2.insert(SPACES_V2_KEY.to_string(), r#"{"version":2,"spaces":[]}"#.to_string());
        save_to_dir(&dir2, migrated2, 2000, "2026-12-29").unwrap();
        let bak2 = backups_dir(&dir2).join(PRE_280_BACKUP_NAME);
        assert!(bak2.is_file());
        assert_eq!(fs::read(&bak2).unwrap(), orig2);

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir2);
    }
}
