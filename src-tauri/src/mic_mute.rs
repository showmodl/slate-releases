//! On-demand Windows Core Audio microphone mute control.
//! Zero background threads or polling timers: capture endpoints are queried only on demand.

use serde::Serialize;
use tauri::Emitter;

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
    use super::MicMuteStatus;
    use std::collections::HashSet;
    use std::ffi::c_void;
    use windows::core::PWSTR;
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        eCapture, eCommunications, eConsole, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED, STGM_READ,
    };
    use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;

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

    fn collect_default_capture_endpoints() -> Result<Vec<(IMMDevice, IAudioEndpointVolume)>, String>
    {
        let enumerator: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
                .map_err(|e| format!("MMDeviceEnumerator failed: {e}"))?;

        let mut seen_ids = HashSet::new();
        let mut endpoints = Vec::new();

        for role in [eCommunications, eConsole] {
            let Ok(device) = (unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, role) }) else {
                continue;
            };
            if let Some(id) = read_device_id(&device) {
                if !seen_ids.insert(id) {
                    continue;
                }
            }
            if let Ok(volume) = unsafe { device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) }
            {
                endpoints.push((device, volume));
            }
        }

        Ok(endpoints)
    }

    pub(super) fn read_mic_status_os() -> Result<MicMuteStatus, String> {
        let _com = ComGuard::init()?;
        let endpoints = collect_default_capture_endpoints()?;
        let Some((dev, vol)) = endpoints.first() else {
            return Ok(MicMuteStatus::unavailable());
        };
        let muted = unsafe { vol.GetMute() }
            .map(|b| b.as_bool())
            .unwrap_or(false);
        let device_name = read_friendly_name(dev);
        Ok(MicMuteStatus {
            available: true,
            muted,
            device_name,
        })
    }

    pub(super) fn set_or_toggle_mic_os(target: Option<bool>) -> Result<MicMuteStatus, String> {
        let _com = ComGuard::init()?;
        let endpoints = collect_default_capture_endpoints()?;
        let Some((primary_dev, primary_vol)) = endpoints.first() else {
            return Ok(MicMuteStatus::unavailable());
        };

        let next_muted = match target {
            Some(m) => m,
            None => !unsafe { primary_vol.GetMute() }
                .map(|b| b.as_bool())
                .unwrap_or(false),
        };

        for (_dev, vol) in &endpoints {
            let _ = unsafe { vol.SetMute(next_muted, std::ptr::null()) };
        }

        let actual_muted = unsafe { primary_vol.GetMute() }
            .map(|b| b.as_bool())
            .unwrap_or(next_muted);
        let device_name = read_friendly_name(primary_dev);

        Ok(MicMuteStatus {
            available: true,
            muted: actual_muted,
            device_name,
        })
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
    let status = win_mic::set_or_toggle_mic_os(target)?;
    let _ = app.emit("slate://mic-mute-changed", &status);
    if show_toast && status.available {
        crate::island::push_mic_status_toast(app, status.muted, status.device_name.clone());
    }
    Ok(status)
}

#[tauri::command]
pub fn get_mic_mute_status() -> Result<MicMuteStatus, String> {
    win_mic::read_mic_status_os()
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
    use super::MicMuteStatus;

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
}
