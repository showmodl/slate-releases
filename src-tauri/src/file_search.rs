//! All-drives compact BFS file & folder search with atomic binary disk cache (`file_index_v3.bin`),
//! reveal-in-Explorer, and native Win32 OLE Drag-and-Drop (`DoDragDrop` + `CF_HDROP`) for Command
//! Palette (`Alt + Space`). Strictly lazy: index is NOT loaded at startup; loads from disk on first
//! search query, refreshes in a `THREAD_PRIORITY_BELOW_NORMAL` thread when stale, and evicts itself
//! from RAM after 5 minutes of inactivity.

use serde::Serialize;
use std::collections::VecDeque;
use std::fs;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

const CACHE_MAGIC: &[u8; 8] = b"SLFI0003";
const CACHE_FILE_NAME: &str = "file_index_v3.bin";
const LEGACY_CACHE_FILE_NAME: &str = "file_index_v2.bin";
const INDEX_CACHE_TTL_SECS: u64 = 1_200; // 20 minutes
const INDEX_IDLE_UNLOAD_SECS: u64 = 300; // 5 minutes
const MAX_GLOBAL_ENTRIES: usize = 300_000;
const MIN_DRIVE_CAP: usize = 75_000;
const MAX_BFS_DEPTH: usize = 12;
const MAX_DIRECT_FILES_PER_DIR: usize = 1_500;
const DEFAULT_SEARCH_LIMIT: usize = 12;
const DEFAULT_PATH_LIMIT: usize = 20;

const SYSTEM_ROOT_IGNORED_DIRS: &[&str] = &[
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
    "recovery",
    "perflogs",
    "msocache",
    "config.msi",
    "documents and settings",
    "intel",
    "amd",
    "nvidia",
    "drivers",
    "$winreagent",
    "$getcurrent",
    "onedrivetemp",
];

const ANY_DEPTH_IGNORED_DIRS: &[&str] = &[
    "$recycle.bin",
    "system volume information",
    "appdata",
    "node_modules",
    ".git",
    ".hg",
    ".svn",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".cache",
    "cache",
    "code cache",
    "gpucache",
    "shadercache",
    "dawncache",
    "crashpad",
    ".gradle",
    ".m2",
    ".nuget",
    "windowsapps",
    "wpsystem",
    "wudownloadcache",
    ".next",
    ".nuxt",
    ".idea",
    ".vs",
    ".vscode",
    "obj",
];

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchItem {
    pub path: String,
    pub name: String,
    pub parent_display: String,
    pub is_dir: bool,
    pub ext: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompactEntry {
    pub dir_idx: u32,
    pub name: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FileIndex {
    pub built_epoch_sec: u64,
    pub dirs: Vec<String>,
    pub entries: Vec<CompactEntry>,
}

pub struct FileSearchInner {
    index: RwLock<Arc<FileIndex>>,
    is_indexing: AtomicBool,
    last_built_at: Mutex<Option<Instant>>,
    last_used_epoch_sec: AtomicU64,
    evict_thread_active: AtomicBool,
    done_signal: (Mutex<u64>, Condvar),
}

impl Default for FileSearchInner {
    fn default() -> Self {
        Self {
            index: RwLock::new(Arc::new(FileIndex::default())),
            is_indexing: AtomicBool::new(false),
            last_built_at: Mutex::new(None),
            last_used_epoch_sec: AtomicU64::new(0),
            evict_thread_active: AtomicBool::new(false),
            done_signal: (Mutex::new(0), Condvar::new()),
        }
    }
}

#[derive(Clone, Default)]
pub struct FileSearchState(Arc<FileSearchInner>);

struct IndexingGuard {
    inner: Arc<FileSearchInner>,
}

impl Drop for IndexingGuard {
    fn drop(&mut self) {
        self.inner.is_indexing.store(false, Ordering::SeqCst);
        let (lock, cvar) = &self.inner.done_signal;
        if let Ok(mut seq) = lock.lock() {
            *seq = seq.wrapping_add(1);
            cvar.notify_all();
        }
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn now_epoch_sec() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn system_time_to_ms(st: Option<SystemTime>) -> u64 {
    st.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

pub fn should_skip_dir(name: &str, is_system_drive_root: bool) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return true;
    }
    let lower = trimmed.to_lowercase();
    if is_system_drive_root && SYSTEM_ROOT_IGNORED_DIRS.contains(&lower.as_str()) {
        return true;
    }
    ANY_DEPTH_IGNORED_DIRS.contains(&lower.as_str())
}

pub fn is_ignored_file_name(name: &str) -> bool {
    let lower = name.trim().to_lowercase();
    if lower.is_empty() {
        return true;
    }
    lower == "desktop.ini"
        || lower == "thumbs.db"
        || lower == "pagefile.sys"
        || lower == "hiberfil.sys"
        || lower == "swapfile.sys"
        || lower.starts_with("~$")
        || lower.ends_with(".tmp")
}

#[cfg(windows)]
fn is_hidden_or_system(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
    let attrs = meta.file_attributes();
    (attrs & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM)) != 0
}

#[cfg(not(windows))]
fn is_hidden_or_system(_meta: &fs::Metadata) -> bool {
    false
}

#[cfg(windows)]
fn lower_current_thread_priority() {
    use windows::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
    };
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    }
}

#[cfg(not(windows))]
fn lower_current_thread_priority() {}

fn cache_file_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(CACHE_FILE_NAME))
}

fn read_u32_le<R: Read>(r: &mut R) -> Option<u32> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b).ok()?;
    Some(u32::from_le_bytes(b))
}

fn read_u64_le<R: Read>(r: &mut R) -> Option<u64> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b).ok()?;
    Some(u64::from_le_bytes(b))
}

fn read_u16_le<R: Read>(r: &mut R) -> Option<u16> {
    let mut b = [0u8; 2];
    r.read_exact(&mut b).ok()?;
    Some(u16::from_le_bytes(b))
}

fn read_len_prefixed_utf8<R: Read>(r: &mut R, scratch: &mut Vec<u8>) -> Option<String> {
    let len = read_u16_le(r)? as usize;
    scratch.resize(len, 0);
    r.read_exact(scratch).ok()?;
    String::from_utf8(scratch.clone()).ok()
}

pub fn save_index_to_cache_path(path: &Path, index: &FileIndex) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut tmp_os = path.as_os_str().to_os_string();
    tmp_os.push(".tmp");
    let tmp_path = PathBuf::from(tmp_os);

    let file = fs::File::create(&tmp_path).map_err(|e| e.to_string())?;
    let mut w = BufWriter::with_capacity(64 * 1024, file);

    w.write_all(CACHE_MAGIC).map_err(|e| e.to_string())?;
    w.write_all(&index.built_epoch_sec.to_le_bytes())
        .map_err(|e| e.to_string())?;
    w.write_all(&(index.dirs.len() as u32).to_le_bytes())
        .map_err(|e| e.to_string())?;
    for dir in &index.dirs {
        let bytes = dir.as_bytes();
        let len = u16::try_from(bytes.len()).map_err(|_| "dir_path_too_long".to_string())?;
        w.write_all(&len.to_le_bytes()).map_err(|e| e.to_string())?;
        w.write_all(bytes).map_err(|e| e.to_string())?;
    }

    w.write_all(&(index.entries.len() as u32).to_le_bytes())
        .map_err(|e| e.to_string())?;
    for entry in &index.entries {
        let name_bytes = entry.name.as_bytes();
        let name_len =
            u16::try_from(name_bytes.len()).map_err(|_| "entry_name_too_long".to_string())?;
        let flags: u8 = if entry.is_dir { 1 } else { 0 };
        w.write_all(&entry.dir_idx.to_le_bytes())
            .map_err(|e| e.to_string())?;
        w.write_all(&[flags]).map_err(|e| e.to_string())?;
        w.write_all(&entry.size_bytes.to_le_bytes())
            .map_err(|e| e.to_string())?;
        w.write_all(&entry.modified_ms.to_le_bytes())
            .map_err(|e| e.to_string())?;
        w.write_all(&name_len.to_le_bytes())
            .map_err(|e| e.to_string())?;
        w.write_all(name_bytes).map_err(|e| e.to_string())?;
    }

    w.flush().map_err(|e| e.to_string())?;
    drop(w);
    fs::rename(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        e.to_string()
    })
}

pub fn load_index_from_cache_path(path: &Path) -> Option<FileIndex> {
    let file = fs::File::open(path).ok()?;
    let mut r = BufReader::with_capacity(64 * 1024, file);

    let mut magic = [0u8; 8];
    r.read_exact(&mut magic).ok()?;
    if &magic != CACHE_MAGIC {
        return None;
    }

    let max_reasonable = (MAX_GLOBAL_ENTRIES + 100_000) as u32;
    let built_epoch_sec = read_u64_le(&mut r)?;
    let dirs_count = read_u32_le(&mut r)?;
    if dirs_count > max_reasonable {
        return None;
    }

    let mut scratch = Vec::with_capacity(256);
    let mut dirs = Vec::with_capacity(dirs_count as usize);
    for _ in 0..dirs_count {
        let d = read_len_prefixed_utf8(&mut r, &mut scratch)?;
        dirs.push(d);
    }

    let entries_count = read_u32_le(&mut r)?;
    if entries_count > max_reasonable {
        return None;
    }

    let mut entries = Vec::with_capacity(entries_count as usize);
    let mut flag_buf = [0u8; 1];
    for _ in 0..entries_count {
        let dir_idx = read_u32_le(&mut r)?;
        if dir_idx as usize >= dirs.len() {
            return None;
        }
        r.read_exact(&mut flag_buf).ok()?;
        let is_dir = (flag_buf[0] & 1) != 0;
        let size_bytes = read_u64_le(&mut r)?;
        let modified_ms = read_u64_le(&mut r)?;
        let name = read_len_prefixed_utf8(&mut r, &mut scratch)?;
        entries.push(CompactEntry {
            dir_idx,
            name,
            is_dir,
            size_bytes,
            modified_ms,
        });
    }

    Some(FileIndex {
        built_epoch_sec,
        dirs,
        entries,
    })
}

fn fair_drive_caps(lengths: &[usize], global_budget: usize) -> Vec<usize> {
    let n = lengths.len();
    if n == 0 {
        return Vec::new();
    }
    let total: usize = lengths.iter().sum();
    if total <= global_budget {
        return lengths.to_vec();
    }

    let mut caps = vec![0usize; n];
    let mut remaining_budget = global_budget;
    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by_key(|&i| lengths[i]);

    for (pos, &idx) in order.iter().enumerate() {
        let left = n - pos;
        let share = remaining_budget / left;
        let take = lengths[idx].min(share);
        caps[idx] = take;
        remaining_budget = remaining_budget.saturating_sub(take);
    }
    caps
}

#[cfg(windows)]
fn discover_fixed_drives() -> Vec<(PathBuf, bool)> {
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives};

    const DRIVE_FIXED: u32 = 3;
    let sys_letter = std::env::var("SystemDrive")
        .ok()
        .and_then(|v| v.chars().find(|c| c.is_ascii_alphabetic()))
        .map(|c| c.to_ascii_uppercase())
        .unwrap_or('C');

    let mut drives = Vec::new();
    let mask = unsafe { GetLogicalDrives() };
    for bit in 0..26u32 {
        if (mask & (1u32 << bit)) == 0 {
            continue;
        }
        let letter = (b'A' + bit as u8) as char;
        let root_w = [letter as u16, b':' as u16, b'\\' as u16, 0];
        let dtype = unsafe { GetDriveTypeW(PCWSTR(root_w.as_ptr())) };
        if dtype == DRIVE_FIXED {
            drives.push((
                PathBuf::from(format!("{letter}:\\")),
                letter.eq_ignore_ascii_case(&sys_letter),
            ));
        }
    }

    if drives.is_empty() {
        drives.push((PathBuf::from(format!("{sys_letter}:\\")), true));
    }
    drives
}

#[cfg(windows)]
fn filetime_to_unix_ms(ft: windows::Win32::Foundation::FILETIME) -> u64 {
    let ticks = ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64);
    const EPOCH_DIFF_100NS: u64 = 116_444_736_000_000_000;
    if ticks <= EPOCH_DIFF_100NS {
        0
    } else {
        (ticks - EPOCH_DIFF_100NS) / 10_000
    }
}

#[cfg(windows)]
fn scan_single_drive(
    root: &Path,
    is_sys_drive: bool,
    drive_cap: usize,
) -> (Vec<String>, Vec<CompactEntry>) {
    use std::ffi::c_void;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows::Win32::Storage::FileSystem::{
        FindClose, FindExInfoBasic, FindExSearchNameMatch, FindFirstFileExW, FindNextFileW,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_ATTRIBUTE_SYSTEM, FIND_FIRST_EX_LARGE_FETCH, WIN32_FIND_DATAW,
    };

    lower_current_thread_priority();

    let mut dirs: Vec<String> = Vec::with_capacity(4_096);
    let mut entries: Vec<CompactEntry> = Vec::with_capacity(drive_cap.min(65_536));
    let mut queue: VecDeque<(String, usize)> = VecDeque::with_capacity(1_024);

    let root_str = root.to_string_lossy().into_owned();
    queue.push_back((root_str, 0));

    let mut find_data = WIN32_FIND_DATAW::default();

    while let Some((dir_str, depth)) = queue.pop_front() {
        if entries.len() >= drive_cap {
            break;
        }
        let pattern = if dir_str.ends_with('\\') {
            format!("{dir_str}*")
        } else {
            format!("{dir_str}\\*")
        };
        let pattern_w = to_wide_null(&pattern);

        let handle = match unsafe {
            FindFirstFileExW(
                PCWSTR(pattern_w.as_ptr()),
                FindExInfoBasic,
                &mut find_data as *mut WIN32_FIND_DATAW as *mut c_void,
                FindExSearchNameMatch,
                None,
                FIND_FIRST_EX_LARGE_FETCH,
            )
        } {
            Ok(h) if h != INVALID_HANDLE_VALUE => h,
            _ => continue,
        };

        let mut lazy_dir_idx: Option<u32> = None;
        let mut direct_files: usize = 0;

        loop {
            let name_len = find_data
                .cFileName
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(find_data.cFileName.len());
            let name_u16 = &find_data.cFileName[..name_len];
            let is_dot = name_len == 1 && name_u16[0] == b'.' as u16;
            let is_dotdot =
                name_len == 2 && name_u16[0] == b'.' as u16 && name_u16[1] == b'.' as u16;

            if !is_dot && !is_dotdot && name_len > 0 {
                let attrs = find_data.dwFileAttributes;
                let skip_attrs = (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0
                    || (attrs & (FILE_ATTRIBUTE_HIDDEN.0 | FILE_ATTRIBUTE_SYSTEM.0)) != 0;

                if !skip_attrs {
                    let name = String::from_utf16_lossy(name_u16);
                    if !name.is_empty() && name.len() <= u16::MAX as usize {
                        let is_dir = (attrs & FILE_ATTRIBUTE_DIRECTORY.0) != 0;
                        let modified_ms = filetime_to_unix_ms(find_data.ftLastWriteTime);

                        if is_dir {
                            if !should_skip_dir(&name, is_sys_drive && depth == 0) {
                                let child_path = if dir_str.ends_with('\\') {
                                    format!("{dir_str}{name}")
                                } else {
                                    format!("{dir_str}\\{name}")
                                };

                                if entries.len() < drive_cap && dir_str.len() <= u16::MAX as usize {
                                    let d_idx = *lazy_dir_idx.get_or_insert_with(|| {
                                        let idx = dirs.len() as u32;
                                        dirs.push(dir_str.clone());
                                        idx
                                    });
                                    entries.push(CompactEntry {
                                        dir_idx: d_idx,
                                        name,
                                        is_dir: true,
                                        size_bytes: 0,
                                        modified_ms,
                                    });
                                }

                                if depth + 1 < MAX_BFS_DEPTH
                                    && entries.len() < drive_cap
                                    && child_path.len() <= (u16::MAX as usize - 4)
                                {
                                    queue.push_back((child_path, depth + 1));
                                }
                            }
                        } else {
                            direct_files += 1;
                            // Continue instead of break so subfolders in the same dir are still visited.
                            if direct_files <= MAX_DIRECT_FILES_PER_DIR
                                && !is_ignored_file_name(&name)
                                && entries.len() < drive_cap
                                && dir_str.len() <= u16::MAX as usize
                            {
                                let size_bytes = ((find_data.nFileSizeHigh as u64) << 32)
                                    | (find_data.nFileSizeLow as u64);
                                let d_idx = *lazy_dir_idx.get_or_insert_with(|| {
                                    let idx = dirs.len() as u32;
                                    dirs.push(dir_str.clone());
                                    idx
                                });
                                entries.push(CompactEntry {
                                    dir_idx: d_idx,
                                    name,
                                    is_dir: false,
                                    size_bytes,
                                    modified_ms,
                                });
                            }
                        }
                    }
                }
            }

            if unsafe { FindNextFileW(handle, &mut find_data) }.is_err() {
                break;
            }
        }

        unsafe {
            let _ = FindClose(handle);
        }
    }

    (dirs, entries)
}

#[cfg(windows)]
fn build_full_file_index() -> FileIndex {
    let drives = discover_fixed_drives();
    let drive_cap = (MAX_GLOBAL_ENTRIES / drives.len().max(1)).max(MIN_DRIVE_CAP);

    let per_drive: Vec<(Vec<String>, Vec<CompactEntry>)> = std::thread::scope(|scope| {
        let handles: Vec<_> = drives
            .iter()
            .map(|(root, is_sys)| {
                let root_ref = root.as_path();
                let sys_flag = *is_sys;
                scope.spawn(move || scan_single_drive(root_ref, sys_flag, drive_cap))
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_default())
            .collect()
    });

    let lengths: Vec<usize> = per_drive.iter().map(|(_, e)| e.len()).collect();
    let caps = fair_drive_caps(&lengths, MAX_GLOBAL_ENTRIES);

    let total_entries: usize = caps.iter().sum();
    let total_dirs_est: usize = per_drive.iter().map(|(d, _)| d.len()).sum();
    let mut dirs: Vec<String> = Vec::with_capacity(total_dirs_est);
    let mut entries: Vec<CompactEntry> = Vec::with_capacity(total_entries);

    for ((d_dirs, d_entries), take) in per_drive.into_iter().zip(caps.into_iter()) {
        if take == 0 {
            continue;
        }
        let dir_offset = dirs.len() as u32;
        let mut max_used_dir = 0usize;
        let mut has_used = false;
        for entry in d_entries.into_iter().take(take) {
            let local_idx = entry.dir_idx as usize;
            if !has_used || local_idx > max_used_dir {
                max_used_dir = local_idx;
                has_used = true;
            }
            entries.push(CompactEntry {
                dir_idx: entry.dir_idx + dir_offset,
                ..entry
            });
        }
        if has_used {
            let keep_dirs = (max_used_dir + 1).min(d_dirs.len());
            dirs.extend(d_dirs.into_iter().take(keep_dirs));
        }
    }

    FileIndex {
        built_epoch_sec: now_epoch_sec(),
        dirs,
        entries,
    }
}

#[cfg(not(windows))]
fn build_full_file_index() -> FileIndex {
    FileIndex {
        built_epoch_sec: now_epoch_sec(),
        ..FileIndex::default()
    }
}

fn is_index_fresh(inner: &FileSearchInner) -> bool {
    let has_entries = inner
        .index
        .read()
        .map(|g| !g.entries.is_empty())
        .unwrap_or(false);
    if !has_entries {
        return false;
    }
    if let Ok(g) = inner.last_built_at.lock() {
        if let Some(ts) = *g {
            return ts.elapsed().as_secs() < INDEX_CACHE_TTL_SECS;
        }
    }
    if let Ok(g) = inner.index.read() {
        let age = now_epoch_sec().saturating_sub(g.built_epoch_sec);
        return g.built_epoch_sec > 0 && age < INDEX_CACHE_TTL_SECS;
    }
    false
}

fn notify_index_ready(app: &tauri::AppHandle, inner: &FileSearchInner, count: usize) {
    let (lock, cvar) = &inner.done_signal;
    if let Ok(mut seq) = lock.lock() {
        *seq = seq.wrapping_add(1);
        cvar.notify_all();
    }
    let _ = app.emit("slate://file-index-ready", count);
}

fn try_load_disk_cache(app: &tauri::AppHandle, inner: &Arc<FileSearchInner>) -> Option<(usize, bool)> {
    let path = cache_file_path(app).ok()?;
    let loaded = load_index_from_cache_path(&path)?;
    let count = loaded.entries.len();
    let age_secs = now_epoch_sec().saturating_sub(loaded.built_epoch_sec);
    let fresh = count > 0 && loaded.built_epoch_sec > 0 && age_secs < INDEX_CACHE_TTL_SECS;

    if let Ok(mut g) = inner.index.write() {
        *g = Arc::new(loaded);
    }
    if fresh {
        if let Ok(mut ts) = inner.last_built_at.lock() {
            *ts = Some(Instant::now());
        }
    }
    notify_index_ready(app, inner, count);
    Some((count, fresh))
}

fn rebuild_and_persist_sync(app: &tauri::AppHandle, inner: &Arc<FileSearchInner>) -> usize {
    lower_current_thread_priority();
    let built = build_full_file_index();
    let count = built.entries.len();
    if let Ok(cache_path) = cache_file_path(app) {
        let _ = save_index_to_cache_path(&cache_path, &built);
        if let Some(parent) = cache_path.parent() {
            let legacy = parent.join(LEGACY_CACHE_FILE_NAME);
            if legacy.is_file() {
                let _ = fs::remove_file(legacy);
            }
        }
    }
    if let Ok(mut g) = inner.index.write() {
        *g = Arc::new(built);
    }
    if let Ok(mut ts) = inner.last_built_at.lock() {
        *ts = Some(Instant::now());
    }
    notify_index_ready(app, inner, count);
    count
}

fn trigger_background_refresh(app: &tauri::AppHandle, inner: &Arc<FileSearchInner>, force: bool) {
    if !force && is_index_fresh(inner) {
        return;
    }
    if inner
        .is_indexing
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let app_clone = app.clone();
    let inner_clone = inner.clone();
    let spawn_res = std::thread::Builder::new()
        .name("slate-file-indexer".to_string())
        .spawn(move || {
            let _guard = IndexingGuard {
                inner: inner_clone.clone(),
            };
            lower_current_thread_priority();

            if !force {
                let is_empty = inner_clone
                    .index
                    .read()
                    .map(|g| g.entries.is_empty())
                    .unwrap_or(true);
                if is_empty {
                    if let Some((_, fresh)) = try_load_disk_cache(&app_clone, &inner_clone) {
                        if fresh {
                            return;
                        }
                    }
                }
            }

            let _ = rebuild_and_persist_sync(&app_clone, &inner_clone);
        });
    if spawn_res.is_err() {
        inner.is_indexing.store(false, Ordering::SeqCst);
    }
}

fn touch_last_used(inner: &FileSearchInner) {
    inner.last_used_epoch_sec.store(now_epoch_sec(), Ordering::Relaxed);
}

fn evict_index_if_idle(inner: &FileSearchInner, now_sec: u64, idle_secs: u64) -> bool {
    if inner.is_indexing.load(Ordering::SeqCst) {
        return false;
    }
    let last_used = inner.last_used_epoch_sec.load(Ordering::Relaxed);
    if now_sec.saturating_sub(last_used) < idle_secs {
        return false;
    }
    if let Ok(mut g) = inner.index.write() {
        if g.entries.is_empty() {
            return false;
        }
        *g = Arc::new(FileIndex::default());
    }
    if let Ok(mut ts) = inner.last_built_at.lock() {
        *ts = None;
    }
    true
}

fn ensure_idle_eviction_watcher(inner: &Arc<FileSearchInner>) {
    if inner
        .evict_thread_active
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let weak = Arc::downgrade(inner);
    let spawned = std::thread::Builder::new()
        .name("slate-file-idx-evict".to_string())
        .spawn(move || {
            lower_current_thread_priority();
            loop {
                std::thread::sleep(Duration::from_secs(30));
                let Some(arc) = weak.upgrade() else {
                    break;
                };
                let is_empty = arc
                    .index
                    .read()
                    .map(|g| g.entries.is_empty())
                    .unwrap_or(true);
                if is_empty && !arc.is_indexing.load(Ordering::SeqCst) {
                    arc.evict_thread_active.store(false, Ordering::SeqCst);
                    break;
                }
                if evict_index_if_idle(&arc, now_epoch_sec(), INDEX_IDLE_UNLOAD_SECS) {
                    arc.evict_thread_active.store(false, Ordering::SeqCst);
                    break;
                }
            }
        });
    if spawned.is_err() {
        inner.evict_thread_active.store(false, Ordering::SeqCst);
    }
}

#[inline]
fn lowercase_into(src: &str, buf: &mut String) {
    buf.clear();
    if src.is_ascii() {
        buf.push_str(src);
        buf.make_ascii_lowercase();
    } else {
        buf.reserve(src.len());
        for ch in src.chars() {
            for lc in ch.to_lowercase() {
                buf.push(lc);
            }
        }
    }
}

#[inline]
fn contains_ascii_icase(haystack: &[u8], needle_lower: &[u8]) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    if needle_lower.len() > haystack.len() {
        return false;
    }
    let first = needle_lower[0];
    let last_start = haystack.len() - needle_lower.len();
    for i in 0..=last_start {
        if haystack[i].to_ascii_lowercase() == first {
            let mut ok = true;
            for j in 1..needle_lower.len() {
                if haystack[i + j].to_ascii_lowercase() != needle_lower[j] {
                    ok = false;
                    break;
                }
            }
            if ok {
                return true;
            }
        }
    }
    false
}

pub fn shorten_parent_display(dir: &str) -> String {
    if dir.chars().count() <= 48 {
        return dir.to_string();
    }
    let norm = dir.replace('/', r"\");
    let parts: Vec<&str> = norm.split('\\').filter(|p| !p.is_empty()).collect();
    if parts.len() <= 2 {
        return norm;
    }
    if parts.len() >= 4 {
        let two_tail = format!(
            r"{}\...\{}\{}",
            parts[0],
            parts[parts.len() - 2],
            parts[parts.len() - 1]
        );
        if two_tail.chars().count() <= 56 {
            return two_tail;
        }
    }
    format!(r"{}\...\{}", parts[0], parts[parts.len() - 1])
}

#[inline]
fn has_word_boundary_prefix(text: &str, token: &str) -> bool {
    let bytes = text.as_bytes();
    let mut start = 0usize;
    while let Some(rel) = text[start..].find(token) {
        let pos = start + rel;
        if pos == 0 {
            return true;
        }
        let prev = bytes[pos - 1];
        if matches!(prev, b'_' | b'-' | b'.' | b' ' | b'(' | b'[' | b'\\') {
            return true;
        }
        start = pos + token.len().max(1);
    }
    false
}

pub fn score_entry(
    entry: &CompactEntry,
    name_lower: &str,
    dir_lower: &str,
    q_full: &str,
    tokens: &[&str],
    now_ms: u64,
) -> i64 {
    if tokens.is_empty() {
        return 0;
    }

    let all_in_name: bool;
    let first_name_tok: &str;

    if tokens.len() == 1 {
        let tok = tokens[0];
        if !name_lower.contains(tok) {
            return 0;
        }
        all_in_name = true;
        first_name_tok = tok;
    } else {
        let mut any_in_name = false;
        let mut every_in_name = true;
        let mut picked = "";
        for &tok in tokens {
            let in_name = name_lower.contains(tok);
            if in_name {
                if !any_in_name {
                    picked = tok;
                }
                any_in_name = true;
            } else {
                every_in_name = false;
                if !dir_lower.contains(tok) {
                    return 0;
                }
            }
        }
        if !any_in_name {
            return 0;
        }
        all_in_name = every_in_name;
        first_name_tok = picked;
    }

    let stem_lower = if entry.is_dir {
        name_lower
    } else {
        match name_lower.rfind('.') {
            Some(dot) if dot > 0 => &name_lower[..dot],
            _ => name_lower,
        }
    };

    let mut score: i64 = 0;

    if name_lower == q_full {
        score += 125;
    } else if stem_lower == q_full || (tokens.len() == 1 && stem_lower == first_name_tok) {
        score += 120;
    }

    if name_lower.starts_with(q_full) || name_lower.starts_with(first_name_tok) {
        let len_pen = name_lower.len().saturating_sub(first_name_tok.len()).min(20) as i64;
        score += 80 - (len_pen / 2);
    } else if tokens.iter().any(|&tok| has_word_boundary_prefix(name_lower, tok)) {
        score += 45;
    } else {
        score += 20;
    }

    if all_in_name {
        score += 25;
    }

    if entry.modified_ms > 0 {
        let age_ms = now_ms.saturating_sub(entry.modified_ms);
        if age_ms < 86_400_000 {
            score += 12;
        } else if age_ms < 7 * 86_400_000 {
            score += 7;
        } else if age_ms < 30 * 86_400_000 {
            score += 3;
        }
    }

    score += (120usize.saturating_sub(dir_lower.len()) / 15) as i64;

    if entry.is_dir && score >= 65 {
        score += 4;
    }

    score
}

fn materialize_item(entry: &CompactEntry, dir: &str) -> FileSearchItem {
    let full_path = if dir.ends_with('\\') {
        format!("{dir}{}", entry.name)
    } else {
        format!("{dir}\\{}", entry.name)
    };
    let ext = if entry.is_dir {
        String::new()
    } else {
        entry
            .name
            .rfind('.')
            .filter(|&dot| dot > 0 && dot + 1 < entry.name.len())
            .map(|dot| entry.name[dot + 1..].to_ascii_lowercase())
            .unwrap_or_default()
    };
    FileSearchItem {
        path: full_path,
        name: entry.name.clone(),
        parent_display: shorten_parent_display(dir),
        is_dir: entry.is_dir,
        ext,
        size_bytes: entry.size_bytes,
        modified_ms: entry.modified_ms,
    }
}

pub fn search_in_index(
    index: &FileIndex,
    query: &str,
    alt_query: Option<&str>,
    limit: usize,
    now_ms: u64,
) -> Vec<FileSearchItem> {
    let q_norm = query.trim().to_lowercase().replace('/', r"\");
    let tokens: Vec<&str> = q_norm.split_whitespace().collect();
    if q_norm.chars().count() < 2 || tokens.is_empty() {
        return Vec::new();
    }

    let alt_norm = alt_query
        .map(|s| s.trim().to_lowercase().replace('/', r"\"))
        .filter(|s| s.chars().count() >= 2 && *s != q_norm);
    let alt_tokens: Vec<&str> = alt_norm
        .as_deref()
        .map(|s| s.split_whitespace().collect())
        .unwrap_or_default();

    let mut scored: Vec<(i64, usize)> = Vec::new();
    let mut name_buf = String::with_capacity(128);
    let mut dir_buf = String::with_capacity(256);
    let single_ascii_fast =
        alt_norm.is_none() && tokens.len() == 1 && tokens[0].is_ascii();
    let single_ascii_needle = if single_ascii_fast {
        tokens[0].as_bytes()
    } else {
        &[]
    };
    let mut cached_dir_idx: u32 = u32::MAX;

    for (idx, entry) in index.entries.iter().enumerate() {
        if single_ascii_fast
            && entry.name.is_ascii()
            && !contains_ascii_icase(entry.name.as_bytes(), single_ascii_needle)
        {
            continue;
        }
        lowercase_into(&entry.name, &mut name_buf);
        if cached_dir_idx != entry.dir_idx {
            let dir_raw = index
                .dirs
                .get(entry.dir_idx as usize)
                .map(String::as_str)
                .unwrap_or("");
            lowercase_into(dir_raw, &mut dir_buf);
            cached_dir_idx = entry.dir_idx;
        }
        let mut best = score_entry(entry, &name_buf, &dir_buf, &q_norm, &tokens, now_ms);
        if let Some(ref alt) = alt_norm {
            if !alt_tokens.is_empty() {
                let s_alt = score_entry(entry, &name_buf, &dir_buf, alt, &alt_tokens, now_ms);
                if s_alt > 0 {
                    let adj = s_alt.saturating_sub(10).max(1);
                    if adj > best {
                        best = adj;
                    }
                }
            }
        }
        if best > 0 {
            scored.push((best, idx));
        }
    }

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0).then_with(|| {
            index.entries[a.1]
                .name
                .to_lowercase()
                .cmp(&index.entries[b.1].name.to_lowercase())
        })
    });

    scored
        .into_iter()
        .take(limit)
        .map(|(_, idx)| {
            let entry = &index.entries[idx];
            let dir = index
                .dirs
                .get(entry.dir_idx as usize)
                .map(String::as_str)
                .unwrap_or("");
            materialize_item(entry, dir)
        })
        .collect()
}

fn make_file_search_item(
    path: &Path,
    name: &str,
    parent_display: &str,
    is_dir: bool,
    meta: &fs::Metadata,
) -> FileSearchItem {
    let ext = if is_dir {
        String::new()
    } else {
        path.extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
    };
    let size_bytes = if is_dir { 0 } else { meta.len() };
    let modified_ms = system_time_to_ms(meta.modified().ok());
    let path_str = strip_verbatim_prefix(path).to_string_lossy().into_owned();
    FileSearchItem {
        path: path_str,
        name: name.to_string(),
        parent_display: parent_display.to_string(),
        is_dir,
        ext,
        size_bytes,
        modified_ms,
    }
}

fn is_direct_path_query(trimmed: &str) -> bool {
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        return true;
    }
    trimmed.starts_with(r"~\") || trimmed.starts_with("~/")
}

fn search_direct_path(raw: &str, alt_query: Option<&str>, limit: usize) -> Vec<FileSearchItem> {
    let trimmed = raw.trim().trim_matches('"').trim();
    let expanded = if let Some(rest) = trimmed.strip_prefix(r"~\").or_else(|| trimmed.strip_prefix("~/")) {
        let Some(base) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) else {
            return Vec::new();
        };
        format!(r"{}\{rest}", base.to_string_lossy().trim_end_matches(['\\', '/']))
    } else {
        trimmed.to_string()
    };

    let normalized = expanded.replace('/', r"\");
    let (dir_path, filter_raw) = if normalized.ends_with('\\') {
        (PathBuf::from(&normalized), String::new())
    } else if let Some(sep_idx) = normalized.rfind('\\') {
        let left = &normalized[..=sep_idx];
        let right = &normalized[sep_idx + 1..];
        (PathBuf::from(left), right.to_string())
    } else {
        return Vec::new();
    };

    if !dir_path.is_dir() {
        return Vec::new();
    }

    let filter_lower = filter_raw.trim().to_lowercase();
    let alt_filter = alt_query
        .map(|s| s.trim().replace('/', r"\"))
        .and_then(|s| s.rsplit('\\').next().map(|p| p.to_lowercase()))
        .filter(|s| !s.is_empty() && *s != filter_lower);
    let show_dot = filter_lower.starts_with('.');
    let parent_label = strip_verbatim_prefix(&dir_path).to_string_lossy().into_owned();

    let Ok(read_dir) = fs::read_dir(&dir_path) else {
        return Vec::new();
    };

    let mut items = Vec::new();
    for dent in read_dir.flatten() {
        let name_os = dent.file_name();
        let Some(name) = name_os.to_str() else {
            continue;
        };
        if !show_dot && is_ignored_file_name(name) {
            continue;
        }
        let name_lower = name.to_lowercase();
        if !filter_lower.is_empty()
            && !name_lower.contains(&filter_lower)
            && !alt_filter.as_ref().is_some_and(|a| name_lower.contains(a))
        {
            continue;
        }
        let Ok(meta) = dent.metadata() else {
            continue;
        };
        if !show_dot && is_hidden_or_system(&meta) {
            continue;
        }
        let is_dir = meta.is_dir();
        items.push(make_file_search_item(&dent.path(), name, &parent_label, is_dir, &meta));
    }

    items.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    items.truncate(limit);
    items
}

pub fn validate_existing_local_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return Err("empty_path".to_string());
    }
    if trimmed.contains('\0') {
        return Err("invalid_path".to_string());
    }
    let path = Path::new(trimmed);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("parent_traversal_not_allowed".to_string());
    }
    if fs::metadata(path).is_err() {
        return Err("path_not_found".to_string());
    }
    Ok(strip_verbatim_prefix(path))
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(windows)]
pub fn open_validated_local_path(raw: &str) -> Result<(), String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let target = validate_existing_local_path(raw)?;
    let target_str = target.to_string_lossy();
    let file_w = to_wide_null(&target_str);
    let dir_w = target
        .parent()
        .and_then(|p| p.to_str())
        .filter(|s| !s.is_empty())
        .map(to_wide_null);
    let dir_ptr = dir_w
        .as_ref()
        .map(|v| PCWSTR(v.as_ptr()))
        .unwrap_or_else(PCWSTR::null);

    let hinst = unsafe {
        ShellExecuteW(
            HWND::default(),
            w!("open"),
            PCWSTR(file_w.as_ptr()),
            PCWSTR::null(),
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

#[cfg(not(windows))]
pub fn open_validated_local_path(raw: &str) -> Result<(), String> {
    let _ = validate_existing_local_path(raw)?;
    Err("unsupported_platform".to_string())
}

#[cfg(windows)]
struct CoUninitGuard(bool);

#[cfg(windows)]
impl Drop for CoUninitGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                windows::Win32::System::Com::CoUninitialize();
            }
        }
    }
}

#[cfg(windows)]
fn reveal_in_explorer_impl(target: &Path) -> Result<(), String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{HWND, S_FALSE, S_OK};
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{
        ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems, ShellExecuteW,
    };
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let _com_guard = CoUninitGuard(hr == S_OK || hr == S_FALSE);

    let target_str = target.to_string_lossy();
    let wide = to_wide_null(&target_str);

    let pidl = unsafe { ILCreateFromPathW(PCWSTR(wide.as_ptr())) };
    if !pidl.is_null() {
        let res = unsafe { SHOpenFolderAndSelectItems(pidl as *const _, None, 0) };
        unsafe {
            ILFree(Some(pidl as *const _));
        }
        if res.is_ok() {
            return Ok(());
        }
    }

    let param = format!("/select,\"{target_str}\"");
    let param_w = to_wide_null(&param);
    let hinst = unsafe {
        ShellExecuteW(
            HWND::default(),
            w!("open"),
            w!("explorer.exe"),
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

#[cfg(not(windows))]
fn reveal_in_explorer_impl(_target: &Path) -> Result<(), String> {
    Err("unsupported_platform".to_string())
}

#[tauri::command]
pub async fn search_local_files(
    app: tauri::AppHandle,
    state: tauri::State<'_, FileSearchState>,
    query: String,
    alt_query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<FileSearchItem>, String> {
    let trimmed = query.trim().to_string();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let inner = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if is_direct_path_query(&trimmed) {
            let max_items = limit.unwrap_or(DEFAULT_PATH_LIMIT).clamp(1, 50);
            search_direct_path(&trimmed, alt_query.as_deref(), max_items)
        } else {
            let max_items = limit.unwrap_or(DEFAULT_SEARCH_LIMIT).clamp(1, 40);
            touch_last_used(&inner);
            let is_empty_before = inner
                .index
                .read()
                .map(|g| g.entries.is_empty())
                .unwrap_or(true);
            if is_empty_before {
                let _ = try_load_disk_cache(&app, &inner);
            }
            if !is_index_fresh(&inner) {
                trigger_background_refresh(&app, &inner, false);
            }
            let is_empty = inner
                .index
                .read()
                .map(|g| g.entries.is_empty())
                .unwrap_or(true);
            if is_empty {
                let (lock, cvar) = &inner.done_signal;
                if let Ok(guard) = lock.lock() {
                    let start_seq = *guard;
                    let _ = cvar.wait_timeout_while(
                        guard,
                        Duration::from_millis(150),
                        |seq| *seq == start_seq,
                    );
                }
            }
            ensure_idle_eviction_watcher(&inner);
            let idx_arc = inner.index.read().map(|g| g.clone()).unwrap_or_default();
            search_in_index(
                &idx_arc,
                &trimmed,
                alt_query.as_deref(),
                max_items,
                now_epoch_ms(),
            )
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn refresh_file_search_index(
    app: tauri::AppHandle,
    state: tauri::State<'_, FileSearchState>,
) -> Result<usize, String> {
    let inner = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        loop {
            if inner
                .is_indexing
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                break;
            }
            let (lock, cvar) = &inner.done_signal;
            if let Ok(guard) = lock.lock() {
                if !inner.is_indexing.load(Ordering::SeqCst) {
                    continue;
                }
                let start_seq = *guard;
                let _ = cvar.wait_timeout_while(
                    guard,
                    Duration::from_millis(250),
                    |seq| *seq == start_seq,
                );
            }
        }
        let _guard = IndexingGuard {
            inner: inner.clone(),
        };
        touch_last_used(&inner);
        let count = rebuild_and_persist_sync(&app, &inner);
        ensure_idle_eviction_watcher(&inner);
        count
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn reveal_in_explorer(path: String) -> Result<(), String> {
    let target = validate_existing_local_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || reveal_in_explorer_impl(&target))
        .await
        .map_err(|e| e.to_string())?
}

// --- Native Win32 OLE Drag-and-Drop (`CF_HDROP`, COPY | LINK only) ---

pub fn build_hdrop_bytes(path: &Path) -> Vec<u8> {
    use std::mem::size_of;

    #[repr(C, packed(1))]
    #[derive(Clone, Copy)]
    struct DropFilesHeader {
        p_files: u32,
        pt_x: i32,
        pt_y: i32,
        f_nc: i32,
        f_wide: i32,
    }

    let clean = strip_verbatim_prefix(path);
    let text = clean.to_string_lossy();
    let utf16: Vec<u16> = text.encode_utf16().chain([0u16, 0u16]).collect();

    let header = DropFilesHeader {
        p_files: size_of::<DropFilesHeader>() as u32,
        pt_x: 0,
        pt_y: 0,
        f_nc: 0,
        f_wide: 1,
    };

    let mut bytes = Vec::with_capacity(size_of::<DropFilesHeader>() + utf16.len() * 2);
    let hdr_bytes = unsafe {
        std::slice::from_raw_parts(
            &header as *const DropFilesHeader as *const u8,
            size_of::<DropFilesHeader>(),
        )
    };
    bytes.extend_from_slice(hdr_bytes);
    for unit in utf16 {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

#[cfg(windows)]
mod ole_drag {
    use super::build_hdrop_bytes;
    use std::ffi::c_void;
    use std::mem::ManuallyDrop;
    use std::path::{Path, PathBuf};
    use std::ptr;
    use std::sync::atomic::{AtomicU32, Ordering};
    use windows::core::{GUID, HRESULT, Interface, IUnknown_Vtbl};
    use windows::Win32::Foundation::{
        BOOL, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, DV_E_FORMATETC,
        E_NOINTERFACE, E_NOTIMPL, E_POINTER, GlobalFree, HGLOBAL, OLE_E_ADVISENOTSUPPORTED, S_OK,
    };
    use windows::Win32::System::Com::{
        DATADIR_GET, DVASPECT_CONTENT, FORMATETC, IDataObject, IDataObject_Vtbl, STGMEDIUM,
        STGMEDIUM_0, TYMED_HGLOBAL,
    };
    use windows::Win32::System::Memory::{
        GMEM_MOVEABLE, GMEM_ZEROINIT, GlobalAlloc, GlobalLock, GlobalUnlock,
    };
    use windows::Win32::System::Ole::{
        CF_HDROP, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_LINK, DROPEFFECT_NONE, DoDragDrop,
        IDropSource, IDropSource_Vtbl, OleInitialize, OleUninitialize,
    };
    use windows::Win32::System::SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS};
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, ReleaseCapture, VK_LBUTTON};
    use windows::Win32::UI::Shell::SHCreateStdEnumFmtEtc;

    fn hdrop_formatetc() -> FORMATETC {
        FORMATETC {
            cfFormat: CF_HDROP.0,
            ptd: ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        }
    }

    fn matches_hdrop(fmt: &FORMATETC) -> bool {
        fmt.cfFormat == CF_HDROP.0
            && (fmt.dwAspect & DVASPECT_CONTENT.0) != 0
            && (fmt.tymed & (TYMED_HGLOBAL.0 as u32)) != 0
            && (fmt.lindex == -1 || fmt.lindex == 0)
    }

    fn build_hdrop_global(path: &Path) -> windows::core::Result<HGLOBAL> {
        let bytes = build_hdrop_bytes(path);
        let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes.len())? };
        let dst = unsafe { GlobalLock(hmem) } as *mut u8;
        if dst.is_null() {
            let _ = unsafe { GlobalFree(hmem) };
            return Err(windows::core::Error::from_win32());
        }
        unsafe {
            ptr::copy_nonoverlapping(bytes.as_ptr(), dst, bytes.len());
            let _ = GlobalUnlock(hmem);
        }
        Ok(hmem)
    }

    #[repr(C)]
    struct FileDataObject {
        vtable: &'static IDataObject_Vtbl,
        count: AtomicU32,
        path: PathBuf,
    }

    unsafe extern "system" fn dobj_qi(
        this: *mut c_void,
        iid: *const GUID,
        out: *mut *mut c_void,
    ) -> HRESULT {
        if iid.is_null() || out.is_null() {
            return E_POINTER;
        }
        let iid_ref = unsafe { &*iid };
        if *iid_ref == <windows::core::IUnknown as Interface>::IID
            || *iid_ref == <IDataObject as Interface>::IID
        {
            unsafe {
                *out = this;
                (*(this as *const FileDataObject))
                    .count
                    .fetch_add(1, Ordering::Relaxed);
            }
            return S_OK;
        }
        unsafe { *out = ptr::null_mut() };
        E_NOINTERFACE
    }

    unsafe extern "system" fn dobj_add_ref(this: *mut c_void) -> u32 {
        unsafe {
            (*(this as *const FileDataObject))
                .count
                .fetch_add(1, Ordering::Relaxed)
                + 1
        }
    }

    unsafe extern "system" fn dobj_release(this: *mut c_void) -> u32 {
        let prev = unsafe {
            (*(this as *const FileDataObject))
                .count
                .fetch_sub(1, Ordering::Release)
        };
        if prev == 1 {
            std::sync::atomic::fence(Ordering::Acquire);
            unsafe { drop(Box::from_raw(this as *mut FileDataObject)) };
            0
        } else {
            prev - 1
        }
    }

    unsafe extern "system" fn dobj_get_data(
        this: *mut c_void,
        pfmt: *const FORMATETC,
        pmed: *mut STGMEDIUM,
    ) -> HRESULT {
        if pfmt.is_null() || pmed.is_null() {
            return E_POINTER;
        }
        let fmt = unsafe { &*pfmt };
        if !matches_hdrop(fmt) {
            return DV_E_FORMATETC;
        }
        let obj = unsafe { &*(this as *const FileDataObject) };
        match build_hdrop_global(&obj.path) {
            Ok(h_global) => {
                unsafe {
                    pmed.write(STGMEDIUM {
                        tymed: TYMED_HGLOBAL.0 as u32,
                        u: STGMEDIUM_0 { hGlobal: h_global },
                        pUnkForRelease: ManuallyDrop::new(None),
                    });
                }
                S_OK
            }
            Err(e) => e.code(),
        }
    }

    unsafe extern "system" fn dobj_get_data_here(
        _this: *mut c_void,
        _pfmt: *const FORMATETC,
        _pmed: *mut STGMEDIUM,
    ) -> HRESULT {
        E_NOTIMPL
    }

    unsafe extern "system" fn dobj_query_get_data(
        _this: *mut c_void,
        pfmt: *const FORMATETC,
    ) -> HRESULT {
        if pfmt.is_null() {
            return E_POINTER;
        }
        if matches_hdrop(unsafe { &*pfmt }) {
            S_OK
        } else {
            DV_E_FORMATETC
        }
    }

    unsafe extern "system" fn dobj_get_canonical(
        _this: *mut c_void,
        _pfmt_in: *const FORMATETC,
        pfmt_out: *mut FORMATETC,
    ) -> HRESULT {
        if !pfmt_out.is_null() {
            unsafe { (*pfmt_out).ptd = ptr::null_mut() };
        }
        E_NOTIMPL
    }

    unsafe extern "system" fn dobj_set_data(
        _this: *mut c_void,
        _pfmt: *const FORMATETC,
        _pmed: *const STGMEDIUM,
        _release: BOOL,
    ) -> HRESULT {
        E_NOTIMPL
    }

    unsafe extern "system" fn dobj_enum_format_etc(
        _this: *mut c_void,
        dir: u32,
        out: *mut *mut c_void,
    ) -> HRESULT {
        if out.is_null() {
            return E_POINTER;
        }
        unsafe { *out = ptr::null_mut() };
        if dir != DATADIR_GET.0 as u32 {
            return E_NOTIMPL;
        }
        let fmts = [hdrop_formatetc()];
        match unsafe { SHCreateStdEnumFmtEtc(&fmts) } {
            Ok(enumerator) => {
                unsafe { *out = enumerator.into_raw() };
                S_OK
            }
            Err(e) => e.code(),
        }
    }

    unsafe extern "system" fn dobj_dadvise(
        _this: *mut c_void,
        _pfmt: *const FORMATETC,
        _advf: u32,
        _sink: *mut c_void,
        _conn: *mut u32,
    ) -> HRESULT {
        OLE_E_ADVISENOTSUPPORTED
    }

    unsafe extern "system" fn dobj_dunadvise(_this: *mut c_void, _conn: u32) -> HRESULT {
        OLE_E_ADVISENOTSUPPORTED
    }

    unsafe extern "system" fn dobj_enum_dadvise(
        _this: *mut c_void,
        out: *mut *mut c_void,
    ) -> HRESULT {
        if !out.is_null() {
            unsafe { *out = ptr::null_mut() };
        }
        OLE_E_ADVISENOTSUPPORTED
    }

    static FILE_DATA_OBJECT_VTBL: IDataObject_Vtbl = IDataObject_Vtbl {
        base__: IUnknown_Vtbl {
            QueryInterface: dobj_qi,
            AddRef: dobj_add_ref,
            Release: dobj_release,
        },
        GetData: dobj_get_data,
        GetDataHere: dobj_get_data_here,
        QueryGetData: dobj_query_get_data,
        GetCanonicalFormatEtc: dobj_get_canonical,
        SetData: dobj_set_data,
        EnumFormatEtc: dobj_enum_format_etc,
        DAdvise: dobj_dadvise,
        DUnadvise: dobj_dunadvise,
        EnumDAdvise: dobj_enum_dadvise,
    };

    fn new_data_object(path: PathBuf) -> IDataObject {
        let raw = Box::into_raw(Box::new(FileDataObject {
            vtable: &FILE_DATA_OBJECT_VTBL,
            count: AtomicU32::new(1),
            path,
        }));
        unsafe { IDataObject::from_raw(raw as *mut c_void) }
    }

    #[repr(C)]
    struct FileDropSource {
        vtable: &'static IDropSource_Vtbl,
        count: AtomicU32,
    }

    unsafe extern "system" fn dsrc_qi(
        this: *mut c_void,
        iid: *const GUID,
        out: *mut *mut c_void,
    ) -> HRESULT {
        if iid.is_null() || out.is_null() {
            return E_POINTER;
        }
        let iid_ref = unsafe { &*iid };
        if *iid_ref == <windows::core::IUnknown as Interface>::IID
            || *iid_ref == <IDropSource as Interface>::IID
        {
            unsafe {
                *out = this;
                (*(this as *const FileDropSource))
                    .count
                    .fetch_add(1, Ordering::Relaxed);
            }
            return S_OK;
        }
        unsafe { *out = ptr::null_mut() };
        E_NOINTERFACE
    }

    unsafe extern "system" fn dsrc_add_ref(this: *mut c_void) -> u32 {
        unsafe {
            (*(this as *const FileDropSource))
                .count
                .fetch_add(1, Ordering::Relaxed)
                + 1
        }
    }

    unsafe extern "system" fn dsrc_release(this: *mut c_void) -> u32 {
        let prev = unsafe {
            (*(this as *const FileDropSource))
                .count
                .fetch_sub(1, Ordering::Release)
        };
        if prev == 1 {
            std::sync::atomic::fence(Ordering::Acquire);
            unsafe { drop(Box::from_raw(this as *mut FileDropSource)) };
            0
        } else {
            prev - 1
        }
    }

    unsafe extern "system" fn dsrc_query_continue(
        _this: *mut c_void,
        escape_pressed: BOOL,
        key_state: MODIFIERKEYS_FLAGS,
    ) -> HRESULT {
        if escape_pressed.as_bool() {
            DRAGDROP_S_CANCEL
        } else if (key_state.0 & MK_LBUTTON.0) == 0 {
            DRAGDROP_S_DROP
        } else {
            S_OK
        }
    }

    unsafe extern "system" fn dsrc_give_feedback(_this: *mut c_void, _effect: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }

    static FILE_DROP_SOURCE_VTBL: IDropSource_Vtbl = IDropSource_Vtbl {
        base__: IUnknown_Vtbl {
            QueryInterface: dsrc_qi,
            AddRef: dsrc_add_ref,
            Release: dsrc_release,
        },
        QueryContinueDrag: dsrc_query_continue,
        GiveFeedback: dsrc_give_feedback,
    };

    fn new_drop_source() -> IDropSource {
        let raw = Box::into_raw(Box::new(FileDropSource {
            vtable: &FILE_DROP_SOURCE_VTBL,
            count: AtomicU32::new(1),
        }));
        unsafe { IDropSource::from_raw(raw as *mut c_void) }
    }

    struct OleUninitGuard(bool);

    impl Drop for OleUninitGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { OleUninitialize() };
            }
        }
    }

    pub fn perform_ole_file_drag(path: PathBuf) -> bool {
        let lbutton_down = unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 };
        if !lbutton_down {
            return false;
        }
        let _ = unsafe { ReleaseCapture() };
        let ole_ok = unsafe { OleInitialize(None) }.is_ok();
        let _ole_guard = OleUninitGuard(ole_ok);

        let data_obj = new_data_object(path);
        let drop_src = new_drop_source();
        let mut effect = DROPEFFECT_NONE;
        // Safety rule: never allow DROPEFFECT_MOVE so files are never removed from source folders.
        let hr = unsafe {
            DoDragDrop(
                &data_obj,
                &drop_src,
                DROPEFFECT_COPY | DROPEFFECT_LINK,
                &mut effect,
            )
        };
        hr == DRAGDROP_S_DROP && effect != DROPEFFECT_NONE
    }
}

struct DragFlagGuard;

impl Drop for DragFlagGuard {
    fn drop(&mut self) {
        crate::quick_capture::set_file_dragging(false);
    }
}

#[tauri::command]
pub async fn start_file_drag(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let valid_path = validate_existing_local_path(&path)?;

    #[cfg(windows)]
    {
        crate::quick_capture::set_file_dragging(true);
        let _drag_guard = DragFlagGuard;

        let (tx, rx) = std::sync::mpsc::channel::<bool>();
        app.run_on_main_thread(move || {
            let dropped = ole_drag::perform_ole_file_drag(valid_path);
            let _ = tx.send(dropped);
        })
        .map_err(|e| e.to_string())?;

        let dropped = tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or(false))
            .await
            .map_err(|e| e.to_string())?;

        drop(_drag_guard);

        if dropped {
            crate::quick_capture::hide_after_file_drop(&app);
            Ok("dropped".to_string())
        } else {
            Ok("cancelled".to_string())
        }
    }

    #[cfg(not(windows))]
    {
        let _ = (app, valid_path);
        Err("unsupported_platform".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        build_hdrop_bytes, fair_drive_caps, is_ignored_file_name, load_index_from_cache_path,
        now_epoch_ms, save_index_to_cache_path, search_in_index, shorten_parent_display,
        should_skip_dir, CompactEntry, FileIndex,
    };
    use std::fs;
    use std::path::Path;

    fn make_entry(dir_idx: u32, name: &str, is_dir: bool, size: u64, mod_ms: u64) -> CompactEntry {
        CompactEntry {
            dir_idx,
            name: name.to_string(),
            is_dir,
            size_bytes: size,
            modified_ms: mod_ms,
        }
    }

    #[test]
    fn binary_cache_roundtrip_preserves_all_fields() {
        let dirs = vec![
            r"G:\Универ\2026".to_string(),
            r"C:\Projects\Slate".to_string(),
        ];
        let original = FileIndex {
            built_epoch_sec: 1_735_000_123,
            dirs,
            entries: vec![
                make_entry(0, "Отчет_диплом.pdf", false, 2_048_576, 1_735_000_100_000),
                make_entry(0, "Фото", true, 0, 1_734_999_000_000),
                make_entry(1, "Cargo.toml", false, 1_942, 1_734_900_000_000),
            ],
        };

        let cache_path = std::env::temp_dir().join(format!(
            "slate_file_index_v3_test_{}.bin",
            now_epoch_ms()
        ));
        save_index_to_cache_path(&cache_path, &original).unwrap();
        let loaded = load_index_from_cache_path(&cache_path).unwrap();
        assert_eq!(loaded, original);

        let _ = fs::remove_file(&cache_path);
    }

    #[test]
    fn multiword_search_matches_name_and_drive_path_and_ranks() {
        let now = 1_735_000_000_000u64;
        let dirs = vec![
            r"G:\Универ\2026".to_string(),
            r"C:\Work\Отчеты".to_string(),
            r"D:\Archive".to_string(),
        ];
        let index = FileIndex {
            built_epoch_sec: now / 1000,
            dirs,
            entries: vec![
                make_entry(0, "Отчет_диплом.pdf", false, 500_000, now - 60_000),
                make_entry(1, "Отчет_квартал.pdf", false, 300_000, now - 60_000),
                make_entry(2, "диплом.docx", false, 200_000, now - 60_000),
                make_entry(2, "курсовая.pdf", false, 100_000, now - 60_000),
                make_entry(2, "Їжак_нотатки.txt", false, 10_000, now - 60_000),
                make_entry(2, "Cargo.toml", false, 1_000, now - 60_000),
            ],
        };

        let by_drive = search_in_index(&index, "g: отчет", None, 10, now);
        assert_eq!(by_drive.len(), 1);
        assert_eq!(by_drive[0].path, r"G:\Универ\2026\Отчет_диплом.pdf");

        let by_words = search_in_index(&index, "диплом pdf", None, 10, now);
        assert_eq!(by_words.len(), 1);
        assert_eq!(by_words[0].path, r"G:\Универ\2026\Отчет_диплом.pdf");

        let by_upper_cyr = search_in_index(&index, "ДИПЛОМ", None, 10, now);
        assert_eq!(by_upper_cyr.len(), 2);

        let by_ukr = search_in_index(&index, "їжак", None, 10, now);
        assert_eq!(by_ukr.len(), 1);
        assert_eq!(by_ukr[0].name, "Їжак_нотатки.txt");

        let by_ascii = search_in_index(&index, "CARGO", None, 10, now);
        assert_eq!(by_ascii.len(), 1);
        assert_eq!(by_ascii[0].name, "Cargo.toml");

        // Single-word search only checks filename, not parent directory path.
        let single_dir_only = search_in_index(&index, "универ", None, 10, now);
        assert!(single_dir_only.is_empty());
    }

    #[test]
    fn idle_eviction_clears_index_after_timeout_and_preserves_when_recent() {
        let inner = super::FileSearchInner::default();
        let sample = FileIndex {
            built_epoch_sec: 100,
            dirs: vec![r"C:\Test".to_string()],
            entries: vec![make_entry(0, "file.txt", false, 10, 1000)],
        };
        *inner.index.write().unwrap() = std::sync::Arc::new(sample);
        inner.last_used_epoch_sec.store(100, std::sync::atomic::Ordering::Relaxed);

        assert!(!super::evict_index_if_idle(&inner, 250, 300));
        assert_eq!(inner.index.read().unwrap().entries.len(), 1);

        assert!(super::evict_index_if_idle(&inner, 401, 300));
        assert!(inner.index.read().unwrap().entries.is_empty());
    }

    #[test]
    fn legacy_v2_magic_is_rejected_cleanly() {
        let path = std::env::temp_dir().join(format!(
            "slate_file_index_v2_reject_{}.bin",
            now_epoch_ms()
        ));
        fs::write(&path, b"SLFI0002\x00\x00\x00\x00\x00\x00\x00\x00").unwrap();
        assert!(load_index_from_cache_path(&path).is_none());
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn system_garbage_filter_skips_os_and_bloat_but_keeps_user_trees() {
        for noisy in ["Windows", "Program Files", "Program Files (x86)", "ProgramData", "Recovery"] {
            assert!(should_skip_dir(noisy, true), "expected sys-root ignored: {noisy}");
        }
        for any_depth in [
            "node_modules",
            ".git",
            "target",
            "AppData",
            "$Recycle.Bin",
            "System Volume Information",
            "Cache",
            "Code Cache",
        ] {
            assert!(should_skip_dir(any_depth, false), "expected dir ignored: {any_depth}");
        }
        for keep in ["Projects", "Users", "slate", "Папка1", "Папка2", "Папка3"] {
            assert!(!should_skip_dir(keep, true), "expected dir kept: {keep}");
        }
        // A backup folder named "Windows" inside a non-system root is preserved.
        assert!(!should_skip_dir("Windows", false));

        for temp in ["desktop.ini", "Thumbs.db", "pagefile.sys", "hiberfil.sys", "swapfile.sys", "~$doc.docx", "a.tmp"] {
            assert!(is_ignored_file_name(temp), "expected file ignored: {temp}");
        }
        assert!(!is_ignored_file_name("Отчет_диплом.pdf"));
    }

    #[test]
    fn shortens_long_parent_display_preserving_drive_letter() {
        let short_dir = r"G:\Папка1\Папка2";
        assert_eq!(shorten_parent_display(short_dir), short_dir);

        let long_dir = r"G:\Универ\АрхивДлинныхРабочихДокументов2026\КурсовыеПроекты\Папка2\Папка3";
        let shortened = shorten_parent_display(long_dir);
        assert!(shortened.starts_with(r"G:\...\"), "got: {shortened}");
        assert!(shortened.ends_with(r"\Папка2\Папка3"), "got: {shortened}");

        // Fair water-filling caps preserve smaller drives while splitting remainder across big ones.
        let caps = fair_drive_caps(&[20_000, 150_000, 150_000], 200_000);
        assert_eq!(caps, vec![20_000, 90_000, 90_000]);
    }

    #[test]
    fn builds_valid_hdrop_payload_with_double_null_utf16() {
        let path = Path::new(r"C:\Test\file.pdf");
        let bytes = build_hdrop_bytes(path);
        assert!(bytes.len() > 24);

        let p_files = u32::from_le_bytes(bytes[0..4].try_into().unwrap());
        let f_wide = i32::from_le_bytes(bytes[16..20].try_into().unwrap());
        assert_eq!(p_files, 20);
        assert_eq!(f_wide, 1);

        let tail = &bytes[20..];
        assert_eq!(tail.len() % 2, 0);
        let units: Vec<u16> = tail
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let expected: Vec<u16> = r"C:\Test\file.pdf".encode_utf16().chain([0u16, 0u16]).collect();
        assert_eq!(units, expected);
        assert_eq!(&tail[tail.len() - 4..], &[0, 0, 0, 0]);
    }
}
