//! Recursive process-tree RAM profiler reporting true `PrivateWorkingSetSize`
//! (`PROCESS_MEMORY_COUNTERS_EX2`) without double-counting shared DLL pages or calling `EmptyWorkingSet`.

use serde::Serialize;
use std::collections::{HashMap, VecDeque};

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryProcessEntry {
    pub pid: u32,
    pub parent_pid: u32,
    pub name: String,
    pub role: String,
    pub group: String,
    pub private_mb: f64,
    pub private_bytes: u64,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDiagnostics {
    pub total_private_mb: f64,
    pub rust_mb: f64,
    pub webview_main_tree_mb: f64,
    pub webview_panels_tree_mb: f64,
    pub gpu_mb: f64,
    pub process_count: usize,
    pub processes: Vec<MemoryProcessEntry>,
    pub main_sleep_state: String,
    pub quick_capture_sleep_state: String,
    pub suspend_blockers: Vec<String>,
}

fn bytes_to_mb_rounded(bytes: u64) -> f64 {
    ((bytes as f64 / (1024.0 * 1024.0)) * 10.0).round() / 10.0
}

/// BFS traversal from `root_pid` returning `(pid, parent_pid, name)` with parents always preceding children.
pub fn collect_descendant_tree(
    root_pid: u32,
    snapshot: &[(u32, u32, String)],
) -> Vec<(u32, u32, String)> {
    let mut name_by_pid: HashMap<u32, (&str, u32)> = HashMap::with_capacity(snapshot.len());
    let mut children_by_parent: HashMap<u32, Vec<u32>> = HashMap::new();

    for (pid, parent_pid, name) in snapshot {
        name_by_pid.insert(*pid, (name.as_str(), *parent_pid));
        if *pid != *parent_pid {
            children_by_parent.entry(*parent_pid).or_default().push(*pid);
        }
    }

    let mut ordered = Vec::new();
    let mut seen = HashMap::<u32, ()>::new();
    let mut queue = VecDeque::new();

    if let Some(&(name, parent_pid)) = name_by_pid.get(&root_pid) {
        ordered.push((root_pid, parent_pid, name.to_string()));
        seen.insert(root_pid, ());
        queue.push_back(root_pid);
    } else {
        ordered.push((root_pid, 0, "slate.exe".to_string()));
        seen.insert(root_pid, ());
        queue.push_back(root_pid);
    }

    while let Some(cur) = queue.pop_front() {
        if let Some(kids) = children_by_parent.get(&cur) {
            for &kid in kids {
                if seen.contains_key(&kid) {
                    continue;
                }
                if let Some(&(name, parent_pid)) = name_by_pid.get(&kid) {
                    seen.insert(kid, ());
                    ordered.push((kid, parent_pid, name.to_string()));
                    queue.push_back(kid);
                }
            }
        }
    }

    ordered
}

/// Classifies a process into `(role, group)` where `group` is one of `rust | main | panels | other`.
pub fn classify_process_role_and_group(
    exe_name: &str,
    cmdline: Option<&str>,
    parent_group: Option<&str>,
    is_root: bool,
) -> (String, String) {
    if is_root {
        return ("Rust (slate.exe)".to_string(), "rust".to_string());
    }

    let exe_low = exe_name.to_ascii_lowercase();
    let cmd_norm = cmdline
        .map(|s| s.to_ascii_lowercase().replace('/', "\\"))
        .unwrap_or_default();

    let is_panels = cmd_norm.contains(r"webview_data\panels")
        || cmd_norm.contains("slate_webview_panels")
        || parent_group == Some("panels");

    let group = if is_panels {
        "panels"
    } else if exe_low.contains("msedgewebview2") || parent_group == Some("main") {
        "main"
    } else {
        "other"
    };

    let role = if exe_low.contains("msedgewebview2") {
        if cmd_norm.contains("--type=gpu-process") {
            "GPU".to_string()
        } else if cmd_norm.contains("--type=renderer") {
            if cmd_norm.contains("--extension-process") {
                "Renderer (Ext)".to_string()
            } else {
                "Renderer".to_string()
            }
        } else if cmd_norm.contains("--type=utility") {
            if cmd_norm.contains("--utility-sub-type=") {
                if cmd_norm.contains("network") {
                    "Utility (Network)".to_string()
                } else if cmd_norm.contains("storage") {
                    "Utility (Storage)".to_string()
                } else if cmd_norm.contains("audio") {
                    "Utility (Audio)".to_string()
                } else {
                    "Utility".to_string()
                }
            } else {
                "Utility".to_string()
            }
        } else if cmd_norm.contains("--type=crashpad-handler") {
            "Crashpad".to_string()
        } else if cmd_norm.contains("--type=ppapi") {
            "Plugin".to_string()
        } else if group == "panels" {
            "Browser (panels)".to_string()
        } else {
            "Browser (main)".to_string()
        }
    } else {
        exe_name.to_string()
    };

    (role, group.to_string())
}

#[cfg(windows)]
fn collect_memory_diagnostics_impl() -> MemoryDiagnostics {
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
        PROCESS_MEMORY_COUNTERS_EX2,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
    };

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() && !self.0.0.is_null() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    fn read_private_working_set_bytes(handle: HANDLE) -> u64 {
        let mut pmc2 = PROCESS_MEMORY_COUNTERS_EX2::default();
        pmc2.cb = size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
        let ok_ex2 = unsafe {
            GetProcessMemoryInfo(
                handle,
                &mut pmc2 as *mut PROCESS_MEMORY_COUNTERS_EX2 as *mut PROCESS_MEMORY_COUNTERS,
                pmc2.cb,
            )
            .is_ok()
        };
        if ok_ex2 {
            return pmc2.PrivateWorkingSetSize as u64;
        }

        // Fallback only for older Windows builds lacking EX2 support.
        let mut pmc_ex = PROCESS_MEMORY_COUNTERS_EX::default();
        pmc_ex.cb = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
        let ok_ex = unsafe {
            GetProcessMemoryInfo(
                handle,
                &mut pmc_ex as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS,
                pmc_ex.cb,
            )
            .is_ok()
        };
        if ok_ex {
            pmc_ex.PrivateUsage as u64
        } else {
            0
        }
    }

    #[cfg(target_pointer_width = "64")]
    fn read_process_cmdline(handle: HANDLE) -> Option<String> {
        use windows::Win32::System::Diagnostics::Debug::ReadProcessMemory;
        use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
        use windows::core::{s, w};

        #[repr(C)]
        #[derive(Default)]
        struct ProcessBasicInformation {
            exit_status: i32,
            _pad: u32,
            peb_base_address: usize,
            affinity_mask: usize,
            base_priority: i32,
            _pad2: u32,
            unique_process_id: usize,
            inherited_from_unique_process_id: usize,
        }

        #[repr(C)]
        #[derive(Default)]
        struct UnicodeString64 {
            length: u16,
            maximum_length: u16,
            _pad: u32,
            buffer: usize,
        }

        type NtQueryInfoProcFn = unsafe extern "system" fn(
            HANDLE,
            u32,
            *mut c_void,
            u32,
            *mut u32,
        ) -> i32;

        let ntdll = unsafe { GetModuleHandleW(w!("ntdll.dll")).ok()? };
        let proc_addr = unsafe { GetProcAddress(ntdll, s!("NtQueryInformationProcess"))? };
        let nt_query: NtQueryInfoProcFn = unsafe { std::mem::transmute(proc_addr) };

        let mut pbi = ProcessBasicInformation::default();
        let mut ret_len = 0u32;
        let status = unsafe {
            nt_query(
                handle,
                0,
                &mut pbi as *mut ProcessBasicInformation as *mut c_void,
                size_of::<ProcessBasicInformation>() as u32,
                &mut ret_len,
            )
        };
        if status < 0 || pbi.peb_base_address == 0 {
            return None;
        }

        let mut proc_params: usize = 0;
        let mut bytes_read: usize = 0;
        unsafe {
            ReadProcessMemory(
                handle,
                (pbi.peb_base_address + 0x20) as *const c_void,
                &mut proc_params as *mut usize as *mut c_void,
                size_of::<usize>(),
                Some(&mut bytes_read),
            )
            .ok()?;
        }
        if bytes_read != size_of::<usize>() || proc_params == 0 {
            return None;
        }

        let mut cmd_us = UnicodeString64::default();
        bytes_read = 0;
        unsafe {
            ReadProcessMemory(
                handle,
                (proc_params + 0x70) as *const c_void,
                &mut cmd_us as *mut UnicodeString64 as *mut c_void,
                size_of::<UnicodeString64>(),
                Some(&mut bytes_read),
            )
            .ok()?;
        }
        if bytes_read != size_of::<UnicodeString64>()
            || cmd_us.length == 0
            || cmd_us.length > 32_768
            || cmd_us.length % 2 != 0
            || cmd_us.buffer == 0
        {
            return None;
        }

        let wchar_len = (cmd_us.length / 2) as usize;
        let mut buf = vec![0u16; wchar_len];
        bytes_read = 0;
        unsafe {
            ReadProcessMemory(
                handle,
                cmd_us.buffer as *const c_void,
                buf.as_mut_ptr() as *mut c_void,
                cmd_us.length as usize,
                Some(&mut bytes_read),
            )
            .ok()?;
        }
        if bytes_read < 2 {
            return None;
        }
        let valid_u16 = (bytes_read / 2).min(buf.len());
        Some(String::from_utf16_lossy(&buf[..valid_u16]))
    }

    #[cfg(not(target_pointer_width = "64"))]
    fn read_process_cmdline(_handle: HANDLE) -> Option<String> {
        None
    }

    let root_pid = std::process::id();
    let mut snapshot_rows: Vec<(u32, u32, String)> = Vec::new();

    if let Ok(snap) = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }
        && snap != INVALID_HANDLE_VALUE
    {
        let _snap_guard = HandleGuard(snap);
        let mut entry = PROCESSENTRY32W::default();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        if unsafe { Process32FirstW(snap, &mut entry) }.is_ok() {
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                snapshot_rows.push((entry.th32ProcessID, entry.th32ParentProcessID, name));
                if unsafe { Process32NextW(snap, &mut entry) }.is_err() {
                    break;
                }
            }
        }
    }

    let tree = collect_descendant_tree(root_pid, &snapshot_rows);
    let mut group_by_pid: HashMap<u32, String> = HashMap::with_capacity(tree.len());
    let mut processes: Vec<MemoryProcessEntry> = Vec::with_capacity(tree.len());

    let mut total_bytes: u64 = 0;
    let mut rust_bytes: u64 = 0;
    let mut main_bytes: u64 = 0;
    let mut panels_bytes: u64 = 0;
    let mut gpu_bytes: u64 = 0;

    for (pid, parent_pid, name) in tree {
        let is_root = pid == root_pid;
        let full_handle =
            unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid).ok() };
        let (handle_opt, can_read_vm) = if let Some(h) = full_handle {
            (Some(HandleGuard(h)), true)
        } else {
            let lim = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok() };
            (lim.map(HandleGuard), false)
        };

        let (private_bytes, cmdline) = if let Some(ref guard) = handle_opt {
            let bytes = read_private_working_set_bytes(guard.0);
            let cmd = if !is_root && can_read_vm {
                read_process_cmdline(guard.0)
            } else {
                None
            };
            (bytes, cmd)
        } else {
            (0, None)
        };

        let parent_group = group_by_pid.get(&parent_pid).map(String::as_str);
        let (role, group) =
            classify_process_role_and_group(&name, cmdline.as_deref(), parent_group, is_root);
        group_by_pid.insert(pid, group.clone());

        total_bytes = total_bytes.saturating_add(private_bytes);
        match group.as_str() {
            "rust" => rust_bytes = rust_bytes.saturating_add(private_bytes),
            "main" => main_bytes = main_bytes.saturating_add(private_bytes),
            "panels" => panels_bytes = panels_bytes.saturating_add(private_bytes),
            _ => {}
        }
        if role == "GPU" {
            gpu_bytes = gpu_bytes.saturating_add(private_bytes);
        }

        processes.push(MemoryProcessEntry {
            pid,
            parent_pid,
            name,
            role,
            group,
            private_mb: bytes_to_mb_rounded(private_bytes),
            private_bytes,
        });
    }

    processes.sort_by(|a, b| {
        b.private_bytes
            .cmp(&a.private_bytes)
            .then_with(|| a.pid.cmp(&b.pid))
    });

    let power = crate::power_mem::power_diagnostics_snapshot();
    MemoryDiagnostics {
        total_private_mb: bytes_to_mb_rounded(total_bytes),
        rust_mb: bytes_to_mb_rounded(rust_bytes),
        webview_main_tree_mb: bytes_to_mb_rounded(main_bytes),
        webview_panels_tree_mb: bytes_to_mb_rounded(panels_bytes),
        gpu_mb: bytes_to_mb_rounded(gpu_bytes),
        process_count: processes.len(),
        processes,
        main_sleep_state: power.main_sleep_state,
        quick_capture_sleep_state: power.quick_capture_sleep_state,
        suspend_blockers: power.suspend_blockers,
    }
}

#[cfg(not(windows))]
fn collect_memory_diagnostics_impl() -> MemoryDiagnostics {
    let power = crate::power_mem::power_diagnostics_snapshot();
    MemoryDiagnostics {
        total_private_mb: 0.0,
        rust_mb: 0.0,
        webview_main_tree_mb: 0.0,
        webview_panels_tree_mb: 0.0,
        gpu_mb: 0.0,
        process_count: 0,
        processes: Vec::new(),
        main_sleep_state: power.main_sleep_state,
        quick_capture_sleep_state: power.quick_capture_sleep_state,
        suspend_blockers: power.suspend_blockers,
    }
}

pub fn collect_memory_diagnostics() -> MemoryDiagnostics {
    collect_memory_diagnostics_impl()
}

#[tauri::command]
pub async fn get_memory_diagnostics() -> Result<MemoryDiagnostics, String> {
    tauri::async_runtime::spawn_blocking(collect_memory_diagnostics)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::{classify_process_role_and_group, collect_descendant_tree};

    #[test]
    fn descendant_tree_collects_recursive_children_and_excludes_unrelated() {
        let snap = vec![
            (10, 1, "slate.exe".to_string()),
            (20, 10, "msedgewebview2.exe".to_string()),
            (30, 20, "msedgewebview2.exe".to_string()),
            (40, 20, "msedgewebview2.exe".to_string()),
            (50, 10, "msedgewebview2.exe".to_string()),
            (60, 50, "msedgewebview2.exe".to_string()),
            (99, 1, "explorer.exe".to_string()),
            (100, 99, "msedgewebview2.exe".to_string()),
        ];

        let tree = collect_descendant_tree(10, &snap);
        let pids: Vec<u32> = tree.iter().map(|(pid, _, _)| *pid).collect();
        assert_eq!(pids, vec![10, 20, 50, 30, 40, 60]);
    }

    #[test]
    fn classifies_rust_main_and_panels_tree_with_inheritance() {
        assert_eq!(
            classify_process_role_and_group("slate.exe", None, None, true),
            ("Rust (slate.exe)".to_string(), "rust".to_string())
        );

        let (role_main, grp_main) = classify_process_role_and_group(
            "msedgewebview2.exe",
            Some(r#"msedgewebview2.exe --user-data-dir="C:\App\EBWebView""#),
            Some("rust"),
            false,
        );
        assert_eq!((role_main.as_str(), grp_main.as_str()), ("Browser (main)", "main"));

        let (role_panels, grp_panels) = classify_process_role_and_group(
            "msedgewebview2.exe",
            Some(r#"msedgewebview2.exe --user-data-dir="C:/Users/Test/webview_data/panels""#),
            Some("rust"),
            false,
        );
        assert_eq!(
            (role_panels.as_str(), grp_panels.as_str()),
            ("Browser (panels)", "panels")
        );

        let (role_gpu, grp_gpu) = classify_process_role_and_group(
            "msedgewebview2.exe",
            Some("msedgewebview2.exe --type=gpu-process"),
            Some("panels"),
            false,
        );
        assert_eq!((role_gpu.as_str(), grp_gpu.as_str()), ("GPU", "panels"));

        let (role_rend, grp_rend) = classify_process_role_and_group(
            "msedgewebview2.exe",
            Some("msedgewebview2.exe --type=renderer"),
            Some("main"),
            false,
        );
        assert_eq!((role_rend.as_str(), grp_rend.as_str()), ("Renderer", "main"));

        let (role_net, grp_net) = classify_process_role_and_group(
            "msedgewebview2.exe",
            Some("msedgewebview2.exe --type=utility --utility-sub-type=network.mojom.NetworkService"),
            Some("main"),
            false,
        );
        assert_eq!(
            (role_net.as_str(), grp_net.as_str()),
            ("Utility (Network)", "main")
        );
    }

    #[cfg(windows)]
    #[test]
    fn live_current_process_snapshot_reports_positive_private_working_set() {
        let diag = super::collect_memory_diagnostics();
        assert!(diag.process_count >= 1);
        assert!(diag.rust_mb > 0.0);
        assert!(diag.total_private_mb >= diag.rust_mb);
    }
}
