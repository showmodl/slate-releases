use serde::Serialize;

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioEndpointSnapshot {
    pub role: String,
    pub id_short: String,
    pub name: String,
    pub state: String,
    pub volume_pct: Option<u8>,
    pub muted: Option<bool>,
    pub is_bluetooth_hfp: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSessionSnapshot {
    pub pid: u32,
    pub process_name: String,
    pub state: String,
    pub muted: Option<bool>,
    pub device_role: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MicPrivacyAccess {
    pub hklm_global: String,
    pub hkcu_global: String,
    pub hklm_non_packaged: String,
    pub hkcu_non_packaged: String,
    pub effective_blocked: bool,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDiagnosticsSnapshot {
    pub default_render_console: Option<AudioEndpointSnapshot>,
    pub default_render_comms: Option<AudioEndpointSnapshot>,
    pub default_capture_console: Option<AudioEndpointSnapshot>,
    pub default_capture_comms: Option<AudioEndpointSnapshot>,
    pub capture_role_mismatch: bool,
    pub render_role_mismatch: bool,
    pub capture_devices: Vec<AudioEndpointSnapshot>,
    pub capture_sessions: Vec<CaptureSessionSnapshot>,
    pub mic_privacy: MicPrivacyAccess,
    pub errors: Vec<String>,
}

#[cfg(windows)]
mod win_diag {
    use super::{
        AudioDiagnosticsSnapshot, AudioEndpointSnapshot, CaptureSessionSnapshot, MicPrivacyAccess,
    };
    use crate::diagnostics::format_hresult_code;
    use std::ffi::c_void;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;
    use windows::core::{implement, Interface, PCWSTR, PWSTR};
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Foundation::{
        CloseHandle, ERROR_SUCCESS, HANDLE, RPC_E_CHANGED_MODE, S_OK,
    };
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        eCapture, eCommunications, eConsole, eRender, AudioSessionStateActive,
        AudioSessionStateExpired, AudioSessionStateInactive, EDataFlow, ERole,
        IAudioSessionControl, IAudioSessionControl2, IAudioSessionManager2, IMMDevice,
        IMMDeviceEnumerator, IMMNotificationClient, IMMNotificationClient_Impl,
        ISimpleAudioVolume, MMDeviceEnumerator, DEVICE_STATE, DEVICE_STATE_ACTIVE,
        DEVICE_STATE_DISABLED, DEVICE_STATE_NOTPRESENT, DEVICE_STATE_UNPLUGGED,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED, STGM_READ,
    };
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
        KEY_READ, REG_DWORD, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, PROPERTYKEY};

    const MAX_CAPTURE_DEVICES: usize = 24;

    static WATCHER_STARTED: AtomicBool = AtomicBool::new(false);
    static WATCHER_STOP: AtomicBool = AtomicBool::new(false);

    struct ComGuard(bool);

    impl ComGuard {
        fn init_mta() -> Result<Self, i32> {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if hr.is_ok() {
                Ok(Self(true))
            } else if hr == RPC_E_CHANGED_MODE {
                Ok(Self(false))
            } else {
                Err(hr.0)
            }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    struct RegKeyGuard(HKEY);

    impl Drop for RegKeyGuard {
        fn drop(&mut self) {
            if !self.0.0.is_null() {
                unsafe {
                    let _ = RegCloseKey(self.0);
                }
            }
        }
    }

    struct HandleGuard(HANDLE);

    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    fn pwstr_to_string_and_free(ptr: PWSTR) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        let s = unsafe { ptr.to_string() }.ok();
        unsafe {
            CoTaskMemFree(Some(ptr.0 as *const c_void));
        }
        s
    }

    fn short_device_id(full_id: &str) -> String {
        let trimmed = full_id.trim();
        if trimmed.len() <= 14 {
            return trimmed.to_string();
        }
        let tail: String = trimmed
            .chars()
            .rev()
            .take(10)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        format!("…{tail}")
    }

    fn format_device_state(state: DEVICE_STATE) -> String {
        match state {
            DEVICE_STATE_ACTIVE => "Active".to_string(),
            DEVICE_STATE_DISABLED => "Disabled".to_string(),
            DEVICE_STATE_UNPLUGGED => "Unplugged".to_string(),
            DEVICE_STATE_NOTPRESENT => "NotPresent".to_string(),
            other => format!("Unknown(0x{:08X})", other.0),
        }
    }

    fn is_bluetooth_hfp_name(name: &str) -> bool {
        let low = name.to_ascii_lowercase();
        low.contains("hands-free")
            || low.contains("hfp")
            || low.contains("ag audio")
            || low.contains("bluetooth")
    }

    fn read_device_id(dev: &IMMDevice) -> Result<String, i32> {
        let ptr = unsafe { dev.GetId() }.map_err(|e| e.code().0)?;
        Ok(pwstr_to_string_and_free(ptr).unwrap_or_default())
    }

    fn read_friendly_name(dev: &IMMDevice) -> Option<String> {
        let store: IPropertyStore = unsafe { dev.OpenPropertyStore(STGM_READ) }.ok()?;
        let prop = unsafe { store.GetValue(&PKEY_Device_FriendlyName) }.ok()?;
        let ptr = unsafe { PropVariantToStringAlloc(&prop) }.ok()?;
        pwstr_to_string_and_free(ptr)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    fn snapshot_device(dev: &IMMDevice, role: &str) -> (String, AudioEndpointSnapshot) {
        let mut errs = Vec::new();
        let full_id = match read_device_id(dev) {
            Ok(id) => id,
            Err(hr) => {
                errs.push(format!("GetId:{}", format_hresult_code(hr)));
                String::new()
            }
        };
        let state = match unsafe { dev.GetState() } {
            Ok(st) => format_device_state(st),
            Err(e) => {
                errs.push(format!("GetState:{}", format_hresult_code(e.code().0)));
                "Unknown".to_string()
            }
        };
        let name = read_friendly_name(dev).unwrap_or_else(|| {
            if full_id.is_empty() {
                "(unnamed)".to_string()
            } else {
                short_device_id(&full_id)
            }
        });
        let (volume_pct, muted) = match unsafe { dev.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) } {
            Ok(vol) => {
                let v = match unsafe { vol.GetMasterVolumeLevelScalar() } {
                    Ok(s) => Some((s.clamp(0.0, 1.0) * 100.0).round() as u8),
                    Err(e) => {
                        errs.push(format!("GetVolume:{}", format_hresult_code(e.code().0)));
                        None
                    }
                };
                let m = match unsafe { vol.GetMute() } {
                    Ok(b) => Some(b.as_bool()),
                    Err(e) => {
                        errs.push(format!("GetMute:{}", format_hresult_code(e.code().0)));
                        None
                    }
                };
                (v, m)
            }
            Err(e) => {
                errs.push(format!("IAudioEndpointVolume:{}", format_hresult_code(e.code().0)));
                (None, None)
            }
        };
        let is_bluetooth_hfp = is_bluetooth_hfp_name(&name);
        let error = if errs.is_empty() {
            None
        } else {
            Some(errs.join("; "))
        };
        let snap = AudioEndpointSnapshot {
            role: role.to_string(),
            id_short: short_device_id(&full_id),
            name,
            state,
            volume_pct,
            muted,
            is_bluetooth_hfp,
            error,
        };
        (full_id, snap)
    }

    fn process_basename_for_pid(pid: u32) -> String {
        if pid == 0 {
            return "System".to_string();
        }
        let handle = match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
            Ok(h) => h,
            Err(_) => return format!("pid:{pid}"),
        };
        let _guard = HandleGuard(handle);
        let mut buf = vec![0u16; 512];
        let mut len = buf.len() as u32;
        if unsafe {
            QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
        }
        .is_err()
            || len == 0
        {
            return format!("pid:{pid}");
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        Path::new(&full)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("pid:{pid}"))
    }

    fn collect_sessions_for_device(
        dev: &IMMDevice,
        role: &str,
        out: &mut Vec<CaptureSessionSnapshot>,
        errors: &mut Vec<String>,
    ) {
        let mgr: IAudioSessionManager2 = match unsafe { dev.Activate(CLSCTX_ALL, None) } {
            Ok(m) => m,
            Err(e) => {
                errors.push(format!(
                    "capture({role}) IAudioSessionManager2: {}",
                    format_hresult_code(e.code().0)
                ));
                return;
            }
        };
        let sessions = match unsafe { mgr.GetSessionEnumerator() } {
            Ok(s) => s,
            Err(e) => {
                errors.push(format!(
                    "capture({role}) GetSessionEnumerator: {}",
                    format_hresult_code(e.code().0)
                ));
                return;
            }
        };
        let count = unsafe { sessions.GetCount() }.unwrap_or(0);
        for i in 0..count {
            let Ok(ctrl): windows::core::Result<IAudioSessionControl> =
                (unsafe { sessions.GetSession(i) })
            else {
                continue;
            };
            let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                continue;
            };
            if unsafe { ctrl2.IsSystemSoundsSession() } == S_OK {
                continue;
            }
            let pid = unsafe { ctrl2.GetProcessId() }.unwrap_or(0);
            let state = match unsafe { ctrl.GetState() } {
                Ok(st) if st == AudioSessionStateActive => "Active",
                Ok(st) if st == AudioSessionStateInactive => "Inactive",
                Ok(st) if st == AudioSessionStateExpired => "Expired",
                _ => "Unknown",
            };
            let muted = ctrl
                .cast::<ISimpleAudioVolume>()
                .ok()
                .and_then(|v| unsafe { v.GetMute() }.ok())
                .map(|b| b.as_bool());
            out.push(CaptureSessionSnapshot {
                pid,
                process_name: process_basename_for_pid(pid),
                state: state.to_string(),
                muted,
                device_role: role.to_string(),
            });
        }
    }

    fn query_reg_sz(root: HKEY, subkey_str: &str, value_name: &str) -> Option<String> {
        let subkey: Vec<u16> = subkey_str.encode_utf16().chain(std::iter::once(0)).collect();
        let val_w: Vec<u16> = value_name.encode_utf16().chain(std::iter::once(0)).collect();

        let mut hkey = HKEY::default();
        if unsafe { RegOpenKeyExW(root, PCWSTR(subkey.as_ptr()), 0, KEY_READ, &mut hkey) }
            != ERROR_SUCCESS
        {
            return None;
        }
        let _guard = RegKeyGuard(hkey);

        let mut val_type = REG_VALUE_TYPE(0);
        let mut byte_len: u32 = 0;
        if unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR(val_w.as_ptr()),
                None,
                Some(&mut val_type),
                None,
                Some(&mut byte_len),
            )
        } != ERROR_SUCCESS
            || byte_len == 0
        {
            return None;
        }
        if val_type != REG_SZ && val_type != REG_EXPAND_SZ {
            return None;
        }

        let mut buf = vec![0u8; byte_len as usize];
        if unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR(val_w.as_ptr()),
                None,
                Some(&mut val_type),
                Some(buf.as_mut_ptr()),
                Some(&mut byte_len),
            )
        } != ERROR_SUCCESS
        {
            return None;
        }

        let u16_len = (byte_len as usize) / 2;
        let mut wide = Vec::with_capacity(u16_len);
        for chunk in buf[..u16_len * 2].chunks_exact(2) {
            wide.push(u16::from_le_bytes([chunk[0], chunk[1]]));
        }
        while wide.last() == Some(&0) {
            wide.pop();
        }
        let s = String::from_utf16_lossy(&wide).trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }

    fn query_reg_dword(root: HKEY, subkey_str: &str, value_name: &str) -> Option<u32> {
        let subkey: Vec<u16> = subkey_str.encode_utf16().chain(std::iter::once(0)).collect();
        let val_w: Vec<u16> = value_name.encode_utf16().chain(std::iter::once(0)).collect();

        let mut hkey = HKEY::default();
        if unsafe { RegOpenKeyExW(root, PCWSTR(subkey.as_ptr()), 0, KEY_READ, &mut hkey) }
            != ERROR_SUCCESS
        {
            return None;
        }
        let _guard = RegKeyGuard(hkey);

        let mut val_type = REG_VALUE_TYPE(0);
        let mut buf = [0u8; 4];
        let mut byte_len: u32 = 4;
        if unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR(val_w.as_ptr()),
                None,
                Some(&mut val_type),
                Some(buf.as_mut_ptr()),
                Some(&mut byte_len),
            )
        } != ERROR_SUCCESS
            || val_type != REG_DWORD
            || byte_len != 4
        {
            return None;
        }
        Some(u32::from_le_bytes(buf))
    }

    fn read_mic_privacy() -> MicPrivacyAccess {
        const BASE_KEY: &str =
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone";
        const NON_PKG_KEY: &str =
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone\NonPackaged";

        let read_val = |root: HKEY, key: &str| {
            query_reg_sz(root, key, "Value").unwrap_or_else(|| "NotSet".to_string())
        };
        let hklm_global = read_val(HKEY_LOCAL_MACHINE, BASE_KEY);
        let hkcu_global = read_val(HKEY_CURRENT_USER, BASE_KEY);
        let hklm_non_packaged = read_val(HKEY_LOCAL_MACHINE, NON_PKG_KEY);
        let hkcu_non_packaged = read_val(HKEY_CURRENT_USER, NON_PKG_KEY);

        let effective_blocked = [
            &hklm_global,
            &hkcu_global,
            &hklm_non_packaged,
            &hkcu_non_packaged,
        ]
        .iter()
        .any(|v| v.eq_ignore_ascii_case("Deny"));

        MicPrivacyAccess {
            hklm_global,
            hkcu_global,
            hklm_non_packaged,
            hkcu_non_packaged,
            effective_blocked,
        }
    }

    pub(super) fn read_windows_build_string() -> String {
        const CV_KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
        let mut product = query_reg_sz(HKEY_LOCAL_MACHINE, CV_KEY, "ProductName")
            .unwrap_or_else(|| "Windows".to_string());
        let display_ver = query_reg_sz(HKEY_LOCAL_MACHINE, CV_KEY, "DisplayVersion")
            .unwrap_or_default();
        let build_str = query_reg_sz(HKEY_LOCAL_MACHINE, CV_KEY, "CurrentBuildNumber")
            .unwrap_or_default();
        let ubr = query_reg_dword(HKEY_LOCAL_MACHINE, CV_KEY, "UBR");

        if build_str.parse::<u32>().unwrap_or(0) >= 22000 && product.starts_with("Windows 10") {
            product = product.replacen("Windows 10", "Windows 11", 1);
        }

        let mut out = product;
        if !display_ver.is_empty() {
            out.push(' ');
            out.push_str(&display_ver);
        }
        if !build_str.is_empty() {
            if let Some(u) = ubr {
                out.push_str(&format!(" (Build {build_str}.{u})"));
            } else {
                out.push_str(&format!(" (Build {build_str})"));
            }
        }
        out
    }

    pub(super) fn collect_audio_diagnostics_snapshot() -> AudioDiagnosticsSnapshot {
        let mut snap = AudioDiagnosticsSnapshot {
            mic_privacy: read_mic_privacy(),
            ..AudioDiagnosticsSnapshot::default()
        };

        let _com = match ComGuard::init_mta() {
            Ok(g) => g,
            Err(hr) => {
                let msg = format!("CoInitializeEx failed: {}", format_hresult_code(hr));
                crate::diagnostics::record_error("audio", &msg);
                snap.errors.push(msg);
                return snap;
            }
        };

        let enumerator: IMMDeviceEnumerator =
            match unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) } {
                Ok(e) => e,
                Err(e) => {
                    let msg = format!(
                        "MMDeviceEnumerator failed: {}",
                        format_hresult_code(e.code().0)
                    );
                    crate::diagnostics::record_error("audio", &msg);
                    snap.errors.push(msg);
                    return snap;
                }
            };

        let mut render_console_id = String::new();
        let mut render_comms_id = String::new();
        let mut cap_console_id = String::new();
        let mut cap_comms_id = String::new();
        let mut cap_console_dev: Option<IMMDevice> = None;
        let mut cap_comms_dev: Option<IMMDevice> = None;

        match unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) } {
            Ok(dev) => {
                let (id, s) = snapshot_device(&dev, "console");
                render_console_id = id;
                if let Some(ref e) = s.error {
                    snap.errors.push(format!("render(console): {e}"));
                }
                snap.default_render_console = Some(s);
            }
            Err(e) => snap.errors.push(format!(
                "default render(console): {}",
                format_hresult_code(e.code().0)
            )),
        }

        match unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eCommunications) } {
            Ok(dev) => {
                let (id, s) = snapshot_device(&dev, "communications");
                render_comms_id = id;
                if let Some(ref e) = s.error {
                    snap.errors.push(format!("render(comms): {e}"));
                }
                snap.default_render_comms = Some(s);
            }
            Err(e) => snap.errors.push(format!(
                "default render(comms): {}",
                format_hresult_code(e.code().0)
            )),
        }

        match unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, eConsole) } {
            Ok(dev) => {
                let (id, s) = snapshot_device(&dev, "console");
                cap_console_id = id;
                if let Some(ref e) = s.error {
                    snap.errors.push(format!("capture(console): {e}"));
                }
                snap.default_capture_console = Some(s);
                cap_console_dev = Some(dev);
            }
            Err(e) => snap.errors.push(format!(
                "default capture(console): {}",
                format_hresult_code(e.code().0)
            )),
        }

        match unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, eCommunications) } {
            Ok(dev) => {
                let (id, s) = snapshot_device(&dev, "communications");
                cap_comms_id = id;
                if let Some(ref e) = s.error {
                    snap.errors.push(format!("capture(comms): {e}"));
                }
                snap.default_capture_comms = Some(s);
                cap_comms_dev = Some(dev);
            }
            Err(e) => snap.errors.push(format!(
                "default capture(comms): {}",
                format_hresult_code(e.code().0)
            )),
        }

        snap.render_role_mismatch = !render_console_id.is_empty()
            && !render_comms_id.is_empty()
            && render_console_id != render_comms_id;
        snap.capture_role_mismatch = !cap_console_id.is_empty()
            && !cap_comms_id.is_empty()
            && cap_console_id != cap_comms_id;

        if let Some(dev) = cap_console_dev.as_ref() {
            collect_sessions_for_device(dev, "console", &mut snap.capture_sessions, &mut snap.errors);
        }
        if snap.capture_role_mismatch {
            if let Some(dev) = cap_comms_dev.as_ref() {
                collect_sessions_for_device(
                    dev,
                    "communications",
                    &mut snap.capture_sessions,
                    &mut snap.errors,
                );
            }
        }
        snap.capture_sessions.sort_by(|a, b| {
            let rank = |s: &str| match s {
                "Active" => 0,
                "Inactive" => 1,
                _ => 2,
            };
            rank(&a.state)
                .cmp(&rank(&b.state))
                .then_with(|| a.process_name.to_lowercase().cmp(&b.process_name.to_lowercase()))
        });

        match unsafe {
            enumerator.EnumAudioEndpoints(
                eCapture,
                DEVICE_STATE(DEVICE_STATE_ACTIVE.0 | DEVICE_STATE_DISABLED.0),
            )
        } {
            Ok(collection) => {
                let count = unsafe { collection.GetCount() }.unwrap_or(0);
                for i in 0..count {
                    if let Ok(dev) = unsafe { collection.Item(i) } {
                        let (_, s) = snapshot_device(&dev, "capture");
                        snap.capture_devices.push(s);
                    }
                }
                snap.capture_devices.sort_by(|a, b| {
                    let a_active = a.state == "Active";
                    let b_active = b.state == "Active";
                    b_active
                        .cmp(&a_active)
                        .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                });
                snap.capture_devices.truncate(MAX_CAPTURE_DEVICES);
            }
            Err(e) => snap.errors.push(format!(
                "EnumAudioEndpoints(capture): {}",
                format_hresult_code(e.code().0)
            )),
        }

        snap
    }

    enum DeviceChangeMsg {
        StateChanged { id: String, state: u32 },
        Added { id: String },
        Removed { id: String },
        DefaultChanged { flow: i32, role: i32, id: String },
    }

    #[implement(IMMNotificationClient)]
    struct AudioDeviceChangeClient {
        tx: mpsc::Sender<DeviceChangeMsg>,
    }

    impl IMMNotificationClient_Impl for AudioDeviceChangeClient_Impl {
        fn OnDeviceStateChanged(
            &self,
            pwstrdeviceid: &PCWSTR,
            dwnewstate: DEVICE_STATE,
        ) -> windows::core::Result<()> {
            let id = unsafe { pwstrdeviceid.to_string() }.unwrap_or_default();
            let _ = self.tx.send(DeviceChangeMsg::StateChanged {
                id,
                state: dwnewstate.0,
            });
            Ok(())
        }

        fn OnDeviceAdded(&self, pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
            let id = unsafe { pwstrdeviceid.to_string() }.unwrap_or_default();
            let _ = self.tx.send(DeviceChangeMsg::Added { id });
            Ok(())
        }

        fn OnDeviceRemoved(&self, pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
            let id = unsafe { pwstrdeviceid.to_string() }.unwrap_or_default();
            let _ = self.tx.send(DeviceChangeMsg::Removed { id });
            Ok(())
        }

        fn OnDefaultDeviceChanged(
            &self,
            flow: EDataFlow,
            role: ERole,
            pwstrdefaultdeviceid: &PCWSTR,
        ) -> windows::core::Result<()> {
            let id = unsafe { pwstrdefaultdeviceid.to_string() }.unwrap_or_default();
            let _ = self.tx.send(DeviceChangeMsg::DefaultChanged {
                flow: flow.0,
                role: role.0,
                id,
            });
            Ok(())
        }

        fn OnPropertyValueChanged(
            &self,
            _pwstrdeviceid: &PCWSTR,
            _key: &PROPERTYKEY,
        ) -> windows::core::Result<()> {
            Ok(())
        }
    }

    fn resolve_label_for_id(enumerator: &IMMDeviceEnumerator, raw_id: &str) -> (String, bool) {
        if raw_id.is_empty() {
            return ("(none)".to_string(), false);
        }
        let wide: Vec<u16> = raw_id.encode_utf16().chain(std::iter::once(0)).collect();
        if let Ok(dev) = unsafe { enumerator.GetDevice(PCWSTR(wide.as_ptr())) } {
            let name = read_friendly_name(&dev).unwrap_or_else(|| short_device_id(raw_id));
            let is_capture = dev
                .cast::<windows::Win32::Media::Audio::IMMEndpoint>()
                .ok()
                .and_then(|ep| unsafe { ep.GetDataFlow() }.ok())
                .is_some_and(|f| f == eCapture);
            return (name, is_capture);
        }
        (short_device_id(raw_id), false)
    }

    pub(super) fn start_device_change_listener() {
        if WATCHER_STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        WATCHER_STOP.store(false, Ordering::SeqCst);

        let spawned = std::thread::Builder::new()
            .name("slate-audio-watcher".to_string())
            .spawn(|| {
                let _com = match ComGuard::init_mta() {
                    Ok(g) => g,
                    Err(hr) => {
                        crate::diagnostics::record_warn(
                            "audio",
                            format!("Device watcher COM init failed: {}", format_hresult_code(hr)),
                        );
                        WATCHER_STARTED.store(false, Ordering::SeqCst);
                        return;
                    }
                };
                let enumerator: IMMDeviceEnumerator =
                    match unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) } {
                        Ok(e) => e,
                        Err(e) => {
                            crate::diagnostics::record_warn(
                                "audio",
                                format!(
                                    "Device watcher enumerator failed: {}",
                                    format_hresult_code(e.code().0)
                                ),
                            );
                            WATCHER_STARTED.store(false, Ordering::SeqCst);
                            return;
                        }
                    };

                let (tx, rx) = mpsc::channel::<DeviceChangeMsg>();
                let client: IMMNotificationClient = AudioDeviceChangeClient { tx }.into();
                if let Err(e) = unsafe { enumerator.RegisterEndpointNotificationCallback(&client) }
                {
                    crate::diagnostics::record_warn(
                        "audio",
                        format!(
                            "RegisterEndpointNotificationCallback failed: {}",
                            format_hresult_code(e.code().0)
                        ),
                    );
                    WATCHER_STARTED.store(false, Ordering::SeqCst);
                    return;
                }

                while !WATCHER_STOP.load(Ordering::SeqCst) {
                    match rx.recv_timeout(Duration::from_millis(500)) {
                        Ok(msg) => match msg {
                            DeviceChangeMsg::StateChanged { id, state } => {
                                let (name, is_cap) = resolve_label_for_id(&enumerator, &id);
                                let cat = if is_cap { "mic" } else { "audio" };
                                let st_str = format_device_state(DEVICE_STATE(state));
                                let text = format!("Device state changed: {name} -> {st_str}");
                                if state == DEVICE_STATE_ACTIVE.0 {
                                    crate::diagnostics::record_info(cat, text);
                                } else {
                                    crate::diagnostics::record_warn(cat, text);
                                }
                            }
                            DeviceChangeMsg::Added { id } => {
                                let (name, is_cap) = resolve_label_for_id(&enumerator, &id);
                                let cat = if is_cap { "mic" } else { "audio" };
                                crate::diagnostics::record_info(
                                    cat,
                                    format!("Device added: {name}"),
                                );
                            }
                            DeviceChangeMsg::Removed { id } => {
                                let (name, is_cap) = resolve_label_for_id(&enumerator, &id);
                                let cat = if is_cap { "mic" } else { "audio" };
                                crate::diagnostics::record_warn(
                                    cat,
                                    format!("Device removed: {name}"),
                                );
                            }
                            DeviceChangeMsg::DefaultChanged { flow, role, id } => {
                                let (name, _) = resolve_label_for_id(&enumerator, &id);
                                let flow_str = if flow == eCapture.0 {
                                    "capture"
                                } else {
                                    "render"
                                };
                                let role_str = match role {
                                    r if r == eConsole.0 => "console",
                                    r if r == eCommunications.0 => "comms",
                                    _ => "multimedia",
                                };
                                let cat = if flow == eCapture.0 { "mic" } else { "audio" };
                                crate::diagnostics::record_info(
                                    cat,
                                    format!("Default {flow_str}({role_str}) -> {name}"),
                                );
                            }
                        },
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }

                let _ = unsafe { enumerator.UnregisterEndpointNotificationCallback(&client) };
                WATCHER_STARTED.store(false, Ordering::SeqCst);
            });

        if spawned.is_err() {
            WATCHER_STARTED.store(false, Ordering::SeqCst);
        }
    }

    pub(super) fn stop_device_change_listener() {
        WATCHER_STOP.store(true, Ordering::SeqCst);
    }
}

#[cfg(not(windows))]
mod win_diag {
    use super::AudioDiagnosticsSnapshot;

    pub(super) fn read_windows_build_string() -> String {
        std::env::consts::OS.to_string()
    }

    pub(super) fn collect_audio_diagnostics_snapshot() -> AudioDiagnosticsSnapshot {
        AudioDiagnosticsSnapshot::default()
    }

    pub(super) fn start_device_change_listener() {}

    pub(super) fn stop_device_change_listener() {}
}

pub fn read_windows_build_string() -> String {
    win_diag::read_windows_build_string()
}

pub fn collect_audio_diagnostics_snapshot() -> AudioDiagnosticsSnapshot {
    win_diag::collect_audio_diagnostics_snapshot()
}

pub fn start_device_change_listener() {
    win_diag::start_device_change_listener();
}

pub fn stop_device_change_listener() {
    win_diag::stop_device_change_listener();
}

#[cfg(test)]
mod tests {
    use super::{collect_audio_diagnostics_snapshot, read_windows_build_string};

    #[test]
    fn windows_build_string_is_non_empty() {
        let build = read_windows_build_string();
        assert!(!build.trim().is_empty());
    }

    #[test]
    fn audio_diagnostics_snapshot_does_not_panic() {
        let snap = collect_audio_diagnostics_snapshot();
        assert!(snap.capture_devices.len() <= 24);
    }
}
