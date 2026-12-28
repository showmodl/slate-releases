//! On-demand Windows Core Audio microphone mute control.
//! Preserves user mic-mute intent across output device switches with short delayed re-checks.

use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::Emitter;

static DESIRED_MIC_MUTED: AtomicBool = AtomicBool::new(false);
static DESIRED_MIC_INIT: AtomicBool = AtomicBool::new(false);
static REENFORCE_GEN: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MicMuteStatus {
    pub available: bool,
    pub muted: bool,
    pub device_name: Option<String>,
}

impl MicMuteStatus {
    fn unavailable() -> Self {
        Self {
            available: false,
            muted: false,
            device_name: None,
        }
    }
}

pub(crate) struct MicActionOutcome {
    pub(crate) status: MicMuteStatus,
    pub(crate) synced_roles: usize,
    pub(crate) console_desc: Option<String>,
    pub(crate) comms_desc: Option<String>,
}

#[cfg(windows)]
mod win_mic {
    use super::{compute_combined_mic_muted, compute_next_mic_mute, MicActionOutcome, MicMuteStatus};
    use std::collections::HashSet;
    use std::ffi::c_void;
    use windows::core::{GUID, Interface, PWSTR};
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_OK};
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        eCapture, eCommunications, eConsole, IAudioSessionControl,
        IAudioSessionControl2, IAudioSessionManager2, IMMDevice, IMMDeviceEnumerator,
        ISimpleAudioVolume, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED, STGM_READ,
    };
    use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;

    const SLATE_MIC_EVENT_CTX: GUID = GUID::from_u128(0x534c4154_455f_4d49_435f_4d5554455f31);

    struct CaptureEndpoint {
        id_norm: String,
        role_tag: &'static str,
        name: String,
        dev: IMMDevice,
        vol: IAudioEndpointVolume,
    }

    struct ComGuard(bool);

    impl ComGuard {
        fn init() -> Result<Self, String> {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if hr.is_ok() {
                Ok(Self(true))
            } else if hr == RPC_E_CHANGED_MODE {
                Ok(Self(false))
            } else {
                Err(format!("CoInitializeEx failed: {hr:?}"))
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

    fn read_device_id(dev: &IMMDevice) -> Option<String> {
        let ptr = unsafe { dev.GetId() }.ok()?;
        pwstr_to_string_and_free(ptr)
    }

    fn read_friendly_name(dev: &IMMDevice) -> Option<String> {
        let store: IPropertyStore = unsafe { dev.OpenPropertyStore(STGM_READ) }.ok()?;
        let prop = unsafe { store.GetValue(&PKEY_Device_FriendlyName) }.ok()?;
        let ptr = unsafe { PropVariantToStringAlloc(&prop) }.ok()?;
        pwstr_to_string_and_free(ptr)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    fn collect_capture_endpoints() -> Result<(Vec<CaptureEndpoint>, usize), String> {
        let enumerator: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }.map_err(|e| {
                let msg = format!(
                    "MMDeviceEnumerator failed: {}",
                    crate::diagnostics::format_hresult_code(e.code().0)
                );
                crate::diagnostics::record_error("mic", &msg);
                msg
            })?;

        let mut seen_ids: HashSet<String> = HashSet::new();
        let mut endpoints: Vec<CaptureEndpoint> = Vec::new();

        // Query eConsole first, then eCommunications explicitly so both default roles
        // stay synchronized even when Windows splits them (e.g. laptop mic + BT HFP).
        for (role, role_tag) in [(eConsole, "console"), (eCommunications, "comms")] {
            let device = match unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, role) } {
                Ok(d) => d,
                Err(e) => {
                    crate::diagnostics::record_warn(
                        "mic",
                        format!(
                            "GetDefaultAudioEndpoint(eCapture, {role_tag}) failed: {}",
                            crate::diagnostics::format_hresult_code(e.code().0)
                        ),
                    );
                    continue;
                }
            };
            let id_norm = read_device_id(&device)
                .map(|s| s.trim().to_ascii_lowercase())
                .unwrap_or_default();
            if !id_norm.is_empty() && seen_ids.contains(&id_norm) {
                if let Some(existing) = endpoints.iter_mut().find(|ep| ep.id_norm == id_norm) {
                    if existing.role_tag == "console" && role_tag == "comms" {
                        existing.role_tag = "both";
                    }
                }
                continue;
            }
            let name = read_friendly_name(&device).unwrap_or_else(|| "Microphone".to_string());
            match unsafe { device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) } {
                Ok(vol) => {
                    if !id_norm.is_empty() {
                        seen_ids.insert(id_norm.clone());
                    }
                    endpoints.push(CaptureEndpoint {
                        id_norm,
                        role_tag,
                        name,
                        dev: device,
                        vol,
                    });
                }
                Err(e) => {
                    crate::diagnostics::record_warn(
                        "mic",
                        format!(
                            "IAudioEndpointVolume activate failed ({role_tag}, {name}): {}",
                            crate::diagnostics::format_hresult_code(e.code().0)
                        ),
                    );
                }
            }
        }
        let default_count = endpoints.len();

        // Keep remaining active capture endpoints in sync (virtual routers / AGC siblings).
        if let Ok(collection) =
            unsafe { enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE) }
        {
            let count = unsafe { collection.GetCount() }.unwrap_or(0);
            for i in 0..count {
                let Ok(device) = (unsafe { collection.Item(i) }) else {
                    continue;
                };
                let id_norm = read_device_id(&device)
                    .map(|s| s.trim().to_ascii_lowercase())
                    .unwrap_or_default();
                if !id_norm.is_empty() && !seen_ids.insert(id_norm.clone()) {
                    continue;
                }
                let name = read_friendly_name(&device).unwrap_or_else(|| "Microphone".to_string());
                match unsafe { device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) } {
                    Ok(vol) => endpoints.push(CaptureEndpoint {
                        id_norm,
                        role_tag: "extra",
                        name,
                        dev: device,
                        vol,
                    }),
                    Err(e) => {
                        crate::diagnostics::record_warn(
                            "mic",
                            format!(
                                "IAudioEndpointVolume activate failed (extra, {name}): {}",
                                crate::diagnostics::format_hresult_code(e.code().0)
                            ),
                        );
                    }
                }
            }
        }

        Ok((endpoints, default_count))
    }

    fn read_endpoint_mute_states(endpoints: &[CaptureEndpoint]) -> Vec<bool> {
        let mut states = Vec::with_capacity(endpoints.len());
        for ep in endpoints {
            match unsafe { ep.vol.GetMute() } {
                Ok(b) => states.push(b.as_bool()),
                Err(e) => {
                    crate::diagnostics::record_warn(
                        "mic",
                        format!(
                            "GetMute failed ({}, {}): {}",
                            ep.role_tag,
                            ep.name,
                            crate::diagnostics::format_hresult_code(e.code().0)
                        ),
                    );
                }
            }
        }
        states
    }

    fn set_endpoint_mute_resilient(ep: &CaptureEndpoint, next_muted: bool) {
        if let Err(e) = unsafe { ep.vol.SetMute(next_muted, &SLATE_MIC_EVENT_CTX) } {
            crate::diagnostics::record_warn(
                "mic",
                format!(
                    "SetMute({next_muted}) failed ({}, {}): {} — retrying with null ctx",
                    ep.role_tag,
                    ep.name,
                    crate::diagnostics::format_hresult_code(e.code().0)
                ),
            );
            if let Err(e2) = unsafe { ep.vol.SetMute(next_muted, std::ptr::null()) } {
                crate::diagnostics::record_warn(
                    "mic",
                    format!(
                        "SetMute({next_muted}) retry failed ({}, {}): {}",
                        ep.role_tag,
                        ep.name,
                        crate::diagnostics::format_hresult_code(e2.code().0)
                    ),
                );
            }
        }
    }

    fn fmt_role_desc(ep: &CaptureEndpoint) -> String {
        let state = match unsafe { ep.vol.GetMute() } {
            Ok(b) if b.as_bool() => "muted",
            Ok(_) => "live",
            Err(_) => "n/a",
        };
        format!("{} ({state})", ep.name)
    }

    fn sync_capture_sessions_mute(dev: &IMMDevice, muted: bool) {
        let mgr = match unsafe { dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) } {
            Ok(m) => m,
            Err(e) => {
                crate::diagnostics::record_warn(
                    "mic",
                    format!(
                        "sync_capture_sessions_mute Activate failed: {}",
                        crate::diagnostics::format_hresult_code(e.code().0)
                    ),
                );
                return;
            }
        };
        let Ok(sessions) = (unsafe { mgr.GetSessionEnumerator() }) else {
            return;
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
            if let Ok(vol) = ctrl.cast::<ISimpleAudioVolume>() {
                let _ = unsafe { vol.SetMute(muted, &SLATE_MIC_EVENT_CTX) };
            }
        }
    }

    pub(super) fn read_mic_status_os() -> Result<MicMuteStatus, String> {
        let _com = ComGuard::init()?;
        let (endpoints, default_count) = collect_capture_endpoints()?;
        let Some(primary) = endpoints.first() else {
            return Ok(MicMuteStatus::unavailable());
        };
        let primary_slice = if default_count > 0 {
            &endpoints[..default_count]
        } else {
            &endpoints[..]
        };
        let states = read_endpoint_mute_states(primary_slice);
        let muted = compute_combined_mic_muted(&states);
        Ok(MicMuteStatus {
            available: true,
            muted,
            device_name: Some(primary.name.clone()),
        })
    }

    pub(super) fn set_or_toggle_mic_os(target: Option<bool>) -> Result<MicActionOutcome, String> {
        let _com = ComGuard::init()?;
        let (endpoints, default_count) = collect_capture_endpoints()?;
        let Some(primary) = endpoints.first() else {
            return Ok(MicActionOutcome {
                status: MicMuteStatus::unavailable(),
                synced_roles: 0,
                console_desc: None,
                comms_desc: None,
            });
        };

        let primary_slice = if default_count > 0 {
            &endpoints[..default_count]
        } else {
            &endpoints[..]
        };
        let current_states = read_endpoint_mute_states(primary_slice);
        let next_muted = compute_next_mic_mute(target, &current_states);

        for ep in &endpoints {
            set_endpoint_mute_resilient(ep, next_muted);
            sync_capture_sessions_mute(&ep.dev, next_muted);
        }

        // Verify default endpoints and retry once with null ctx if any role disagreed.
        for ep in primary_slice {
            if let Ok(actual) = unsafe { ep.vol.GetMute() } {
                if actual.as_bool() != next_muted {
                    let _ = unsafe { ep.vol.SetMute(next_muted, std::ptr::null()) };
                    if unsafe { ep.vol.GetMute() }
                        .map(|b| b.as_bool())
                        .unwrap_or(actual.as_bool())
                        != next_muted
                    {
                        crate::diagnostics::record_warn(
                            "mic",
                            format!(
                                "Verify mismatch after SetMute({next_muted}) on {} ({})",
                                ep.role_tag, ep.name
                            ),
                        );
                    }
                }
            }
        }

        let verified_states = read_endpoint_mute_states(primary_slice);
        let actual_muted = if verified_states.is_empty() {
            next_muted
        } else {
            compute_combined_mic_muted(&verified_states)
        };

        let console_desc = endpoints
            .iter()
            .find(|ep| ep.role_tag == "console" || ep.role_tag == "both")
            .map(fmt_role_desc);
        let comms_desc = endpoints
            .iter()
            .find(|ep| ep.role_tag == "comms" || ep.role_tag == "both")
            .map(fmt_role_desc);

        Ok(MicActionOutcome {
            status: MicMuteStatus {
                available: true,
                muted: actual_muted,
                device_name: Some(primary.name.clone()),
            },
            synced_roles: primary_slice.len(),
            console_desc,
            comms_desc,
        })
    }
}

pub(crate) fn compute_combined_mic_muted(default_states: &[bool]) -> bool {
    !default_states.is_empty() && default_states.iter().all(|&m| m)
}

pub(crate) fn compute_next_mic_mute(target: Option<bool>, default_states: &[bool]) -> bool {
    match target {
        Some(m) => m,
        None => !compute_combined_mic_muted(default_states),
    }
}

#[cfg(not(windows))]
mod win_mic {
    use super::{MicActionOutcome, MicMuteStatus};

    pub(super) fn read_mic_status_os() -> Result<MicMuteStatus, String> {
        Ok(MicMuteStatus::unavailable())
    }

    pub(super) fn set_or_toggle_mic_os(_target: Option<bool>) -> Result<MicActionOutcome, String> {
        Ok(MicActionOutcome {
            status: MicMuteStatus::unavailable(),
            synced_roles: 0,
            console_desc: None,
            comms_desc: None,
        })
    }
}

pub fn apply_mic_mute_action(
    app: &tauri::AppHandle,
    target: Option<bool>,
    show_toast: bool,
) -> Result<MicMuteStatus, String> {
    let outcome = match win_mic::set_or_toggle_mic_os(target) {
        Ok(st) => st,
        Err(err) => {
            crate::diagnostics::record_error("mic", format!("Mic toggle failed: {err}"));
            return Err(err);
        }
    };
    let status = outcome.status;
    if status.available {
        DESIRED_MIC_MUTED.store(status.muted, Ordering::SeqCst);
        DESIRED_MIC_INIT.store(true, Ordering::SeqCst);
        REENFORCE_GEN.fetch_add(1, Ordering::SeqCst);
    }
    if outcome.synced_roles >= 2 {
        crate::diagnostics::record_info(
            "mic",
            format!(
                "Mic action target={target:?} -> available={} muted={} synced_roles={} console={} comms={}",
                status.available,
                status.muted,
                outcome.synced_roles,
                outcome.console_desc.as_deref().unwrap_or("none"),
                outcome.comms_desc.as_deref().unwrap_or("none")
            ),
        );
    } else {
        crate::diagnostics::record_info(
            "mic",
            format!(
                "Mic action target={target:?} -> available={} muted={} synced_roles={} device={}",
                status.available,
                status.muted,
                outcome.synced_roles,
                status.device_name.as_deref().unwrap_or("none")
            ),
        );
    }
    let _ = app.emit("slate://mic-mute-changed", &status);
    if show_toast && status.available {
        crate::island::push_mic_status_toast(app, status.muted, status.device_name.clone());
    }
    Ok(status)
}

pub fn should_preserve_mic_mute_before_output_switch() -> bool {
    if DESIRED_MIC_MUTED.load(Ordering::SeqCst) {
        return true;
    }
    if let Ok(st) = win_mic::read_mic_status_os() {
        if st.available && st.muted {
            DESIRED_MIC_MUTED.store(true, Ordering::SeqCst);
            DESIRED_MIC_INIT.store(true, Ordering::SeqCst);
            return true;
        }
    }
    false
}

pub fn enforce_mic_mute_after_output_switch(app: &tauri::AppHandle) {
    if !DESIRED_MIC_MUTED.load(Ordering::SeqCst) {
        return;
    }
    crate::diagnostics::record_info("mic", "Re-enforcing mic mute after output switch");
    if let Ok(outcome) = win_mic::set_or_toggle_mic_os(Some(true)) {
        let _ = app.emit("slate://mic-mute-changed", &outcome.status);
    }
    let epoch = REENFORCE_GEN.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
    let app_handle = app.clone();
    std::thread::Builder::new()
        .name("slate-mic-reenforce".to_string())
        .spawn(move || {
            for delay_ms in [350u64, 550u64] {
                std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                if !DESIRED_MIC_MUTED.load(Ordering::SeqCst)
                    || REENFORCE_GEN.load(Ordering::SeqCst) != epoch
                {
                    return;
                }
                if let Ok(outcome) = win_mic::set_or_toggle_mic_os(Some(true)) {
                    let _ = app_handle.emit("slate://mic-mute-changed", &outcome.status);
                }
            }
        })
        .ok();
}

#[tauri::command]
pub fn get_mic_mute_status() -> Result<MicMuteStatus, String> {
    let status = win_mic::read_mic_status_os()?;
    if status.available && !DESIRED_MIC_INIT.swap(true, Ordering::SeqCst) {
        DESIRED_MIC_MUTED.store(status.muted, Ordering::SeqCst);
    }
    Ok(status)
}

#[tauri::command]
pub fn toggle_mic_mute(
    app: tauri::AppHandle,
    show_toast: Option<bool>,
) -> Result<MicMuteStatus, String> {
    apply_mic_mute_action(&app, None, show_toast.unwrap_or(true))
}

#[tauri::command]
pub fn set_mic_mute(
    app: tauri::AppHandle,
    muted: bool,
    show_toast: Option<bool>,
) -> Result<MicMuteStatus, String> {
    apply_mic_mute_action(&app, Some(muted), show_toast.unwrap_or(true))
}

#[cfg(test)]
mod tests {
    use super::{compute_combined_mic_muted, compute_next_mic_mute, MicMuteStatus};

    #[test]
    fn serializes_mic_mute_status_in_camel_case() {
        let status = MicMuteStatus {
            available: true,
            muted: true,
            device_name: Some("Microphone (USB)".to_string()),
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["available"], true);
        assert_eq!(json["muted"], true);
        assert_eq!(json["deviceName"], "Microphone (USB)");
    }

    #[test]
    fn computes_consistent_mute_target_across_multiple_roles() {
        // (live, muted) -> status=live, toggle -> (muted, muted)
        assert!(!compute_combined_mic_muted(&[false, true]));
        assert!(compute_next_mic_mute(None, &[false, true]));
        // (muted, live) -> status=live, toggle -> (muted, muted)
        assert!(!compute_combined_mic_muted(&[true, false]));
        assert!(compute_next_mic_mute(None, &[true, false]));
        // (muted, muted) -> status=muted, toggle -> (live, live)
        assert!(compute_combined_mic_muted(&[true, true]));
        assert!(!compute_next_mic_mute(None, &[true, true]));
        // Explicit targets override current mixed state.
        assert!(compute_next_mic_mute(Some(true), &[true, true]));
        assert!(!compute_next_mic_mute(Some(false), &[false, false]));
        assert!(!compute_combined_mic_muted(&[]));
    }
}
