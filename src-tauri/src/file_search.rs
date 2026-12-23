//! On-demand local file & folder search, reveal-in-Explorer, and native Win32 OLE Drag-and-Drop
//! (`DoDragDrop` + `CF_HDROP`) for Command Palette (`Alt + Space`).
//! Zero background threads, watchers, or polling timers: index is built lazily with a 90s TTL.

use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const INDEX_TTL: Duration = Duration::from_secs(90);
const MAX_SCAN_DEPTH: usize = 4;
const MAX_INDEX_ENTRIES: usize = 20_000;
const MAX_SCAN_TIME: Duration = Duration::from_millis(350);
const DEFAULT_SEARCH_LIMIT: usize = 12;
const DEFAULT_PATH_LIMIT: usize = 20;

const IGNORED_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".hg",
    ".svn",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    "appdata",
    "$recycle.bin",
    "system volume information",
    ".cache",
    "dist",
    "build",
    "obj",
    "bin",
    ".idea",
    ".vscode",
    ".gradle",
    "library",
    "packages",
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

#[derive(Clone, Debug)]
struct IndexedEntry {
    item: FileSearchItem,
    name_lower: String,
    parent_lower: String,
}

#[derive(Clone, Default)]
pub struct FileSearchState(Arc<Mutex<Option<(Instant, Vec<IndexedEntry>)>>>);

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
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

pub fn is_ignored_dir_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.starts_with('.') {
        return true;
    }
    let lower = trimmed.to_lowercase();
    IGNORED_DIRS.iter().any(|d| *d == lower)
}

pub fn is_ignored_file_name(name: &str) -> bool {
    let lower = name.trim().to_lowercase();
    if lower.is_empty() {
        return true;
    }
    lower == "desktop.ini"
        || lower == "thumbs.db"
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
fn known_folder_path(folder_id: &windows::core::GUID) -> Option<PathBuf> {
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{SHGetKnownFolderPath, KF_FLAG_DEFAULT};

    let pwstr = unsafe { SHGetKnownFolderPath(folder_id, KF_FLAG_DEFAULT, None).ok()? };
    if pwstr.is_null() {
        return None;
    }
    let path_str = unsafe {
        let mut len = 0usize;
        while *pwstr.0.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(pwstr.0, len);
        let s = String::from_utf16_lossy(slice);
        CoTaskMemFree(Some(pwstr.0 as *const core::ffi::c_void));
        s
    };
    let clean = strip_verbatim_prefix(Path::new(path_str.trim()));
    if clean.is_dir() {
        Some(clean)
    } else {
        None
    }
}

pub fn resolve_user_search_roots() -> Vec<(String, PathBuf)> {
    let mut roots: Vec<(String, PathBuf)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut push_unique = |label: &str, path: PathBuf| {
        let clean = strip_verbatim_prefix(&path);
        if !clean.is_dir() {
            return;
        }
        let key = clean.to_string_lossy().to_lowercase();
        if seen.insert(key) {
            roots.push((label.to_string(), clean));
        }
    };

    #[cfg(windows)]
    {
        use windows::Win32::UI::Shell::{
            FOLDERID_Desktop, FOLDERID_Documents, FOLDERID_Downloads, FOLDERID_Music,
            FOLDERID_Pictures, FOLDERID_Videos,
        };
        let user_profile = std::env::var_os("USERPROFILE").map(PathBuf::from);
        let specs: [(&str, &windows::core::GUID); 6] = [
            ("Desktop", &FOLDERID_Desktop),
            ("Downloads", &FOLDERID_Downloads),
            ("Documents", &FOLDERID_Documents),
            ("Pictures", &FOLDERID_Pictures),
            ("Videos", &FOLDERID_Videos),
            ("Music", &FOLDERID_Music),
        ];
        for (label, guid) in specs {
            if let Some(p) = known_folder_path(guid) {
                push_unique(label, p);
            } else if let Some(ref base) = user_profile {
                push_unique(label, base.join(label));
            }
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            for label in ["Desktop", "Downloads", "Documents", "Pictures", "Videos", "Music"] {
                push_unique(label, home.join(label));
            }
        }
    }

    roots
}

fn make_entry(
    path: &Path,
    name: &str,
    parent_display: &str,
    is_dir: bool,
    meta: &fs::Metadata,
) -> IndexedEntry {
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
    let item = FileSearchItem {
        path: path_str,
        name: name.to_string(),
        parent_display: parent_display.to_string(),
        is_dir,
        ext,
        size_bytes,
        modified_ms,
    };
    IndexedEntry {
        name_lower: name.to_lowercase(),
        parent_lower: parent_display.to_lowercase(),
        item,
    }
}

fn build_search_index() -> Vec<IndexedEntry> {
    let roots = resolve_user_search_roots();
    let started = Instant::now();
    let mut out = Vec::with_capacity(1024);

    // Breadth-first queue so shallow, frequently-used files are always indexed within budget.
    let mut queue: std::collections::VecDeque<(PathBuf, String, usize)> =
        std::collections::VecDeque::new();
    for (label, path) in roots {
        queue.push_back((path, label, 0));
    }

    let mut inspected: usize = 0;
    while let Some((dir, display_parent, depth)) = queue.pop_front() {
        if out.len() >= MAX_INDEX_ENTRIES || started.elapsed() >= MAX_SCAN_TIME {
            break;
        }
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        for dent in read_dir.flatten() {
            inspected += 1;
            if inspected % 64 == 0
                && (out.len() >= MAX_INDEX_ENTRIES || started.elapsed() >= MAX_SCAN_TIME)
            {
                break;
            }
            let Ok(ft) = dent.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let name_os = dent.file_name();
            let Some(name) = name_os.to_str() else {
                continue;
            };
            let is_dir = ft.is_dir();
            if is_dir {
                if is_ignored_dir_name(name) {
                    continue;
                }
            } else if is_ignored_file_name(name) {
                continue;
            }
            let Ok(meta) = dent.metadata() else {
                continue;
            };
            if is_hidden_or_system(&meta) {
                continue;
            }
            let entry_path = dent.path();
            out.push(make_entry(&entry_path, name, &display_parent, is_dir, &meta));
            if is_dir && depth + 1 < MAX_SCAN_DEPTH && out.len() < MAX_INDEX_ENTRIES {
                let next_parent = format!(r"{display_parent}\{name}");
                queue.push_back((entry_path, next_parent, depth + 1));
            }
        }
    }

    out
}

fn ensure_index_and_search(
    cache: &Arc<Mutex<Option<(Instant, Vec<IndexedEntry>)>>>,
    query: &str,
    alt_query: Option<&str>,
    limit: usize,
) -> Vec<FileSearchItem> {
    let q_lower = query.trim().to_lowercase();
    if q_lower.chars().count() < 2 {
        return Vec::new();
    }
    let alt_lower = alt_query
        .map(|s| s.trim().to_lowercase())
        .filter(|s| s.chars().count() >= 2 && *s != q_lower);

    let needs_rebuild = cache
        .lock()
        .ok()
        .map(|g| match g.as_ref() {
            Some((ts, _)) => ts.elapsed() >= INDEX_TTL,
            None => true,
        })
        .unwrap_or(true);

    if needs_rebuild {
        let built = build_search_index();
        if let Ok(mut g) = cache.lock() {
            *g = Some((Instant::now(), built));
        }
    }

    let now_ms = now_epoch_ms();
    let Ok(guard) = cache.lock() else {
        return Vec::new();
    };
    let Some((_, ref entries)) = *guard else {
        return Vec::new();
    };

    let mut scored: Vec<(i64, &FileSearchItem)> = Vec::new();
    for entry in entries {
        let mut best = score_file_match(
            &entry.name_lower,
            &entry.item.ext,
            &entry.parent_lower,
            entry.item.is_dir,
            entry.item.modified_ms,
            now_ms,
            &q_lower,
        );
        if let Some(ref alt) = alt_lower {
            let s_alt = score_file_match(
                &entry.name_lower,
                &entry.item.ext,
                &entry.parent_lower,
                entry.item.is_dir,
                entry.item.modified_ms,
                now_ms,
                alt,
            );
            if s_alt > 0 {
                let adj = s_alt - 15;
                if adj > best {
                    best = adj;
                }
            }
        }
        if best > 0 {
            scored.push((best, &entry.item));
        }
    }

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.name.to_lowercase().cmp(&b.1.name.to_lowercase()))
    });
    scored.into_iter().take(limit).map(|(_, it)| it.clone()).collect()
}

pub fn score_file_match(
    name_lower: &str,
    ext_lower: &str,
    parent_lower: &str,
    is_dir: bool,
    modified_ms: u64,
    now_ms: u64,
    q: &str,
) -> i64 {
    if q.is_empty() {
        return 0;
    }

    let mut base: i64 = 0;

    if name_lower == q {
        base = 1000;
    } else if !is_dir && !ext_lower.is_empty() {
        let suffix = format!(".{ext_lower}");
        if let Some(stem) = name_lower.strip_suffix(&suffix) {
            if stem == q {
                base = 960;
            }
        }
    }

    if base == 0 && name_lower.starts_with(q) {
        let diff = name_lower.chars().count().saturating_sub(q.chars().count()).min(40) as i64;
        base = 860 - diff;
    }

    if base == 0 {
        let word_match = name_lower
            .split(|c: char| matches!(c, '_' | '-' | '.' | ' ' | '(' | '['))
            .any(|part| !part.is_empty() && part.starts_with(q));
        if word_match {
            base = 740;
        }
    }

    if base == 0 {
        if let Some(byte_idx) = name_lower.find(q) {
            let char_pos = name_lower[..byte_idx].chars().count().min(40) as i64;
            base = 600 - char_pos;
        }
    }

    if base == 0 && !ext_lower.is_empty() {
        let q_ext = q.strip_prefix('.').unwrap_or(q);
        if ext_lower == q_ext {
            base = 460;
        }
    }

    if base == 0 && parent_lower.contains(q) {
        base = 360;
    }

    if base == 0 {
        return 0;
    }

    let age_ms = now_ms.saturating_sub(modified_ms);
    let freshness = if modified_ms == 0 {
        0
    } else if age_ms < 86_400_000 {
        24
    } else if age_ms < 7 * 86_400_000 {
        14
    } else if age_ms < 30 * 86_400_000 {
        6
    } else {
        0
    };
    let dir_bonus = if is_dir && base >= 740 { 6 } else { 0 };
    base + freshness + dir_bonus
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
        items.push(make_entry(&dent.path(), name, &parent_label, is_dir, &meta).item);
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
    state: tauri::State<'_, FileSearchState>,
    query: String,
    alt_query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<FileSearchItem>, String> {
    let trimmed = query.trim().to_string();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let cache = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if is_direct_path_query(&trimmed) {
            let max_items = limit.unwrap_or(DEFAULT_PATH_LIMIT).clamp(1, 50);
            search_direct_path(&trimmed, alt_query.as_deref(), max_items)
        } else {
            let max_items = limit.unwrap_or(DEFAULT_SEARCH_LIMIT).clamp(1, 40);
            ensure_index_and_search(&cache, &trimmed, alt_query.as_deref(), max_items)
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn refresh_file_search_index(
    state: tauri::State<'_, FileSearchState>,
) -> Result<usize, String> {
    let cache = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let built = build_search_index();
        let count = built.len();
        if let Ok(mut g) = cache.lock() {
            *g = Some((Instant::now(), built));
        }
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
        build_hdrop_bytes, is_ignored_dir_name, is_ignored_file_name, score_file_match,
    };
    use std::path::Path;

    #[test]
    fn ignores_noisy_and_temp_entries() {
        for noisy in ["node_modules", ".git", "target", "AppData", "$Recycle.Bin", ".vscode"] {
            assert!(is_ignored_dir_name(noisy), "expected dir ignored: {noisy}");
        }
        for keep in ["Downloads", "Projects", "Invoices 2026"] {
            assert!(!is_ignored_dir_name(keep), "expected dir kept: {keep}");
        }
        for temp in ["desktop.ini", "Thumbs.db", "~$report.docx", "scratch.tmp"] {
            assert!(is_ignored_file_name(temp), "expected file ignored: {temp}");
        }
        for keep_file in ["report.pdf", "notes.md", "photo.png"] {
            assert!(
                !is_ignored_file_name(keep_file),
                "expected file kept: {keep_file}"
            );
        }
    }

    #[test]
    fn ranks_file_matches_by_relevance() {
        let now = 1_700_000_000_000u64;
        let old = 1_600_000_000_000u64;
        let exact = score_file_match("report.pdf", "pdf", "documents", false, old, now, "report.pdf");
        let stem = score_file_match("report.pdf", "pdf", "documents", false, old, now, "report");
        let prefix = score_file_match("report_final.pdf", "pdf", "documents", false, old, now, "report");
        let word = score_file_match("my_report.pdf", "pdf", "documents", false, old, now, "report");
        let inner = score_file_match("annualreport.pdf", "pdf", "documents", false, old, now, "report");
        let parent = score_file_match("budget.xlsx", "xlsx", "documents\\reports", false, old, now, "report");
        let miss = score_file_match("music.mp3", "mp3", "music", false, old, now, "report");

        assert!(exact > stem, "{exact} <= {stem}");
        assert!(stem > prefix, "{stem} <= {prefix}");
        assert!(prefix > word, "{prefix} <= {word}");
        assert!(word > inner, "{word} <= {inner}");
        assert!(inner > parent, "{inner} <= {parent}");
        assert_eq!(miss, 0);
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
