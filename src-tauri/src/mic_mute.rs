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

#[cfg(windows)]
mod win_mic {
    use super::{compute_next_mic_mute, MicMuteStatus};
    use std::collections::HashSet;
    use std::ffi::c_void;
    use windows::core::{GUID, Interface, PWSTR};
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_OK};
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        eCapture, eCommunications, eConsole, eMultimedia, IAudioSessionControl,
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

    fn collect_capture_endpoints(
    ) -> Result<(Vec<(IMMDevice, IAudioEndpointVolume)>, usize), String> {
        let enumerator: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }.map_err(|e| {
                let msg = format!(
                    "MMDeviceEnumerator failed: {}",
                    crate::diagnostics::format_hresult_code(e.code().0)
                );
                crate::diagnostics::record_error("mic", &msg);
                msg
            })?;

        let mut seen_ids = HashSet::new();
        let mut endpoints = Vec::new();

        let push_unique = |device: IMMDevice,
                           seen: &mut HashSet<String>,
                           out: &mut Vec<(IMMDevice, IAudioEndpointVolume)>| {
            if let Some(id) = read_device_id(&device) {
                if !seen.insert(id) {
                    return;
                }
            }
            match unsafe { device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) } {
                Ok(volume) => out.push((device, volume)),
                Err(e) => {
                    crate::diagnostics::record_warn(
                        "mic",
                        format!(
                            "IAudioEndpointVolume activate failed: {}",
                            crate::diagnostics::format_hresult_code(e.code().0)
                        ),
                    );
                }
            }
        };

        // Default endpoints first across all 3 Windows roles (index 0 stays primary for naming).
        for role in [eCommunications, eConsole, eMultimedia] {
            if let Ok(device) = unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, role) } {
                push_unique(device, &mut seen_ids, &mut endpoints);
            }
        }
        let default_count = endpoints.len();

        // Include every remaining active capture endpoint so virtual routers/AGC siblings stay in sync.
        if let Ok(collection) =
            unsafe { enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE) }
        {
            let count = unsafe { collection.GetCount() }.unwrap_or(0);
            for i in 0..count {
                if let Ok(device) = unsafe { collection.Item(i) } {
                    push_unique(device, &mut seen_ids, &mut endpoints);
                }
            }
        }

        Ok((endpoints, default_count))
    }

    fn read_endpoint_mute_states(endpoints: &[(IMMDevice, IAudioEndpointVolume)]) -> Vec<bool> {
        endpoints
            .iter()
            .map(|(_, vol)| {
                unsafe { vol.GetMute() }
                    .map(|b| b.as_bool())
                    .unwrap_or(false)
            })
            .collect()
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
        let Some((dev, _vol)) = endpoints.first() else {
            return Ok(MicMuteStatus::unavailable());
        };
        let primary_slice = if default_count > 0 {
            &endpoints[..default_count]
        } else {
            &endpoints[..]
        };
        let states = read_endpoint_mute_states(primary_slice);
        let muted = !states.is_empty() && states.iter().all(|&m| m);
        let device_name = read_friendly_name(dev);
        Ok(MicMuteStatus {
            available: true,
            muted,
            device_name,
        })
    }

    pub(super) fn set_or_toggle_mic_os(target: Option<bool>) -> Result<MicMuteStatus, String> {
        let _com = ComGuard::init()?;
        let (endpoints, default_count) = collect_capture_endpoints()?;
        let Some((primary_dev, _primary_vol)) = endpoints.first() else {
            return Ok(MicMuteStatus::unavailable());
        };

        let primary_slice = if default_count > 0 {
            &endpoints[..default_count]
        } else {
            &endpoints[..]
        };
        let current_states = read_endpoint_mute_states(primary_slice);
        let next_muted = compute_next_mic_mute(target, &current_states);

        for (dev, vol) in &endpoints {
            if let Err(e) = unsafe { vol.SetMute(next_muted, &SLATE_MIC_EVENT_CTX) } {
                crate::diagnostics::record_error(
                    "mic",
                    format!(
                        "Endpoint SetMute({next_muted}) failed: {}",
                        crate::diagnostics::format_hresult_code(e.code().0)
                    ),
                );
            }
            sync_capture_sessions_mute(dev, next_muted);
        }

        let verified_states = read_endpoint_mute_states(primary_slice);
        let actual_muted = if verified_states.is_empty() {
            next_muted
        } else {
            verified_states.iter().all(|&m| m)
        };
        let device_name = read_friendly_name(primary_dev);

        Ok(MicMuteStatus {
            available: true,
            muted: actual_muted,
            device_name,
        })
    }
}

pub(crate) fn compute_next_mic_mute(target: Option<bool>, default_states: &[bool]) -> bool {
    match target {
        Some(m) => m,
        None => {
            let all_muted = !default_states.is_empty() && default_states.iter().all(|&m| m);
            !all_muted
        }
    }
}

#[cfg(not(windows))]
mod win_mic {
    use super::MicMuteStatus;

    pub(super) fn read_mic_status_os() -> Result<MicMuteStatus, String> {
        Ok(MicMuteStatus::unavailable())
    }

    pub(super) fn set_or_toggle_mic_os(_target: Option<bool>) -> Result<MicMuteStatus, String> {
        Ok(MicMuteStatus::unavailable())
    }
}

pub fn apply_mic_mute_action(
    app: &tauri::AppHandle,
    target: Option<bool>,
    show_toast: bool,
) -> Result<MicMuteStatus, String> {
    let status = match win_mic::set_or_toggle_mic_os(target) {
        Ok(st) => st,
        Err(err) => {
            crate::diagnostics::record_error("mic", format!("Mic toggle failed: {err}"));
            return Err(err);
        }
    };
    if status.available {
        DESIRED_MIC_MUTED.store(status.muted, Ordering::SeqCst);
        DESIRED_MIC_INIT.store(true, Ordering::SeqCst);
        REENFORCE_GEN.fetch_add(1, Ordering::SeqCst);
    }
    crate::diagnostics::record_info(
        "mic",
        format!(
            "Mic action target={target:?} -> available={} muted={} device={}",
            status.available,
            status.muted,
            status.device_name.as_deref().unwrap_or("none")
        ),
    );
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
    if let Ok(st) = win_mic::set_or_toggle_mic_os(Some(true)) {
        let _ = app.emit("slate://mic-mute-changed", &st);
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
                if let Ok(st) = win_mic::set_or_toggle_mic_os(Some(true)) {
                    let _ = app_handle.emit("slate://mic-mute-changed", &st);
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
    use super::{compute_next_mic_mute, MicMuteStatus};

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
        assert!(compute_next_mic_mute(None, &[false, false]));
        // If any default role is still unmuted, toggling mutes all of them first.
        assert!(compute_next_mic_mute(None, &[true, false]));
        assert!(!compute_next_mic_mute(None, &[true, true, true]));
        assert!(compute_next_mic_mute(Some(true), &[true, true]));
        assert!(!compute_next_mic_mute(Some(false), &[false, false]));
    }
}
