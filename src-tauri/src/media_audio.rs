use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaState {
    pub has_session: bool,
    pub title: String,
    pub artist: String,
    pub is_playing: bool,
    pub volume: u32,
    pub muted: bool,
    pub output_device: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputDevice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[cfg(windows)]
mod win_impl {
    use super::{AudioOutputDevice, MediaState};
    use core::ffi::c_void;
    use windows::core::{GUID, HSTRING, IUnknown, IUnknown_Vtbl, Interface, PCWSTR, PWSTR};
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSessionManager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus,
    };
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Foundation::{BOOL, RPC_E_CHANGED_MODE};
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        eCommunications, eConsole, eMultimedia, eRender, IMMDevice, IMMDeviceEnumerator,
        MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED, STGM_READ,
    };
    use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;

    const CLSID_POLICY_CONFIG: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);
    const IID_IPOLICY_CONFIG: GUID = GUID::from_u128(0xf8679f50_850a_41cf_9c72_430f290290c8);

    #[repr(C)]
    pub(super) struct IPolicyConfigVtbl {
        pub base: IUnknown_Vtbl,
        pub _pad: [*const c_void; 10],
        pub set_default_endpoint:
            unsafe extern "system" fn(*mut c_void, PCWSTR, i32) -> windows::core::HRESULT,
    }

    struct PolicyConfigPtr(*mut c_void);

    impl Drop for PolicyConfigPtr {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let vtbl = *(self.0 as *const *const IPolicyConfigVtbl);
                    if !vtbl.is_null() {
                        ((*vtbl).base.Release)(self.0);
                    }
                }
            }
        }
    }

    pub(super) struct ComGuard(bool);

    impl ComGuard {
        pub(super) fn init() -> Result<Self, String> {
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

    fn get_enumerator() -> Result<IMMDeviceEnumerator, String> {
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
            .map_err(|e| format!("MMDeviceEnumerator failed: {e}"))
    }

    fn read_device_id(dev: &IMMDevice) -> Option<String> {
        let ptr = unsafe { dev.GetId() }.ok()?;
        pwstr_to_string_and_free(ptr)
    }

    fn read_device_friendly_name(dev: &IMMDevice) -> Option<String> {
        let store: IPropertyStore = unsafe { dev.OpenPropertyStore(STGM_READ) }.ok()?;
        let prop = unsafe { store.GetValue(&PKEY_Device_FriendlyName) }.ok()?;
        let ptr = unsafe { PropVariantToStringAlloc(&prop) }.ok()?;
        pwstr_to_string_and_free(ptr)
    }

    fn default_endpoint_volume() -> Result<(IMMDevice, IAudioEndpointVolume), String> {
        let enumerator = get_enumerator()?;
        let device = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }
            .map_err(|e| format!("No default audio output: {e}"))?;
        let volume: IAudioEndpointVolume = unsafe { device.Activate(CLSCTX_ALL, None) }
            .map_err(|e| format!("IAudioEndpointVolume unavailable: {e}"))?;
        Ok((device, volume))
    }

    pub(super) fn read_audio_summary() -> (u32, bool, String) {
        let Ok((device, volume)) = default_endpoint_volume() else {
            return (0, false, String::new());
        };
        let scalar = unsafe { volume.GetMasterVolumeLevelScalar() }
            .unwrap_or(0.0)
            .clamp(0.0, 1.0);
        let pct = (scalar * 100.0).round() as u32;
        let muted = unsafe { volume.GetMute() }
            .map(BOOL::as_bool)
            .unwrap_or(false);
        let name = read_device_friendly_name(&device).unwrap_or_default();
        (pct, muted, name)
    }

    fn read_smtc_info() -> (bool, String, String, bool) {
        let Ok(op) = GlobalSystemMediaTransportControlsSessionManager::RequestAsync() else {
            return (false, String::new(), String::new(), false);
        };
        let Ok(manager) = op.get() else {
            return (false, String::new(), String::new(), false);
        };
        let Ok(session) = manager.GetCurrentSession() else {
            return (false, String::new(), String::new(), false);
        };

        let is_playing = session
            .GetPlaybackInfo()
            .and_then(|info| info.PlaybackStatus())
            .is_ok_and(|s| s == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing);

        let (title, artist) = session
            .TryGetMediaPropertiesAsync()
            .and_then(|prop_op| prop_op.get())
            .map(|props| {
                let t = props
                    .Title()
                    .map(|h| h.to_string_lossy())
                    .unwrap_or_default();
                let a = props
                    .Artist()
                    .map(|h| h.to_string_lossy())
                    .unwrap_or_default();
                (t, a)
            })
            .unwrap_or_default();

        let has_session = is_playing || !title.trim().is_empty() || !artist.trim().is_empty();
        (has_session, title, artist, is_playing)
    }

    pub fn collect_media_state() -> Result<MediaState, String> {
        let _com = ComGuard::init()?;
        let (has_session, title, artist, is_playing) = read_smtc_info();
        let (volume, muted, output_device) = read_audio_summary();
        Ok(MediaState {
            has_session,
            title,
            artist,
            is_playing,
            volume,
            muted,
            output_device,
        })
    }

    pub fn run_media_control(action: &str) -> Result<(), String> {
        let _com = ComGuard::init()?;
        let manager = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
            .map_err(|e| e.to_string())?
            .get()
            .map_err(|e| e.to_string())?;
        let Ok(session) = manager.GetCurrentSession() else {
            return Ok(());
        };

        let op = match action {
            "play_pause" => session.TryTogglePlayPauseAsync(),
            "next" => session.TrySkipNextAsync(),
            "prev" => session.TrySkipPreviousAsync(),
            other => return Err(format!("Unknown media action: {other}")),
        }
        .map_err(|e| e.to_string())?;

        let _ = op.get().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn apply_system_volume(level: u32) -> Result<u32, String> {
        let _com = ComGuard::init()?;
        let clamped = level.min(100);
        let (_device, volume) = default_endpoint_volume()?;
        let scalar = (clamped as f32) / 100.0;
        unsafe { volume.SetMasterVolumeLevelScalar(scalar, std::ptr::null()) }
            .map_err(|e| format!("SetMasterVolumeLevelScalar failed: {e}"))?;
        if clamped > 0 {
            if let Ok(muted) = unsafe { volume.GetMute() } {
                if muted.as_bool() {
                    let _ = unsafe { volume.SetMute(false, std::ptr::null()) };
                }
            }
        }
        Ok(clamped)
    }

    pub fn flip_system_mute() -> Result<bool, String> {
        let _com = ComGuard::init()?;
        let (_device, volume) = default_endpoint_volume()?;
        let next = !unsafe { volume.GetMute() }
            .map(BOOL::as_bool)
            .unwrap_or(false);
        unsafe { volume.SetMute(next, std::ptr::null()) }
            .map_err(|e| format!("SetMute failed: {e}"))?;
        Ok(next)
    }

    pub fn collect_audio_outputs() -> Result<Vec<AudioOutputDevice>, String> {
        let _com = ComGuard::init()?;
        let enumerator = get_enumerator()?;
        let default_id = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }
            .ok()
            .and_then(|d| read_device_id(&d))
            .unwrap_or_default();

        let collection = unsafe { enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) }
            .map_err(|e| format!("EnumAudioEndpoints failed: {e}"))?;
        let count = unsafe { collection.GetCount() }.unwrap_or(0);

        let mut list = Vec::with_capacity(count as usize);
        for i in 0..count {
            let Ok(dev) = (unsafe { collection.Item(i) }) else {
                continue;
            };
            let Some(id) = read_device_id(&dev) else {
                continue;
            };
            let name = read_device_friendly_name(&dev).unwrap_or_else(|| id.clone());
            let is_default = !default_id.is_empty() && id == default_id;
            list.push(AudioOutputDevice {
                id,
                name,
                is_default,
            });
        }
        Ok(list)
    }

    pub fn switch_audio_output(device_id: &str) -> Result<(), String> {
        let trimmed = device_id.trim();
        if trimmed.is_empty() {
            return Err("Empty audio device id".to_string());
        }
        let _com = ComGuard::init()?;

        let unknown: IUnknown = unsafe { CoCreateInstance(&CLSID_POLICY_CONFIG, None, CLSCTX_ALL) }
            .map_err(|e| format!("IPolicyConfig unavailable: {e}"))?;

        let mut raw_ptr: *mut c_void = std::ptr::null_mut();
        let qi_hr = unsafe {
            (Interface::vtable(&unknown).QueryInterface)(
                unknown.as_raw(),
                &IID_IPOLICY_CONFIG,
                &mut raw_ptr,
            )
        };
        if qi_hr.is_err() || raw_ptr.is_null() {
            return Err(format!("IPolicyConfig QueryInterface failed: {qi_hr:?}"));
        }

        let guard = PolicyConfigPtr(raw_ptr);
        let vtbl = unsafe { *(guard.0 as *const *const IPolicyConfigVtbl) };
        if vtbl.is_null() {
            return Err("IPolicyConfig vtable is null".to_string());
        }

        let wide_id = HSTRING::from(trimmed);
        let id_pcwstr = PCWSTR(wide_id.as_ptr());

        for role in [eConsole.0, eMultimedia.0] {
            let hr = unsafe { ((*vtbl).set_default_endpoint)(guard.0, id_pcwstr, role) };
            if hr.is_err() {
                return Err(format!("SetDefaultEndpoint({role}) failed: {hr:?}"));
            }
        }
        let _ = unsafe { ((*vtbl).set_default_endpoint)(guard.0, id_pcwstr, eCommunications.0) };
        Ok(())
    }
}

#[cfg(not(windows))]
mod win_impl {
    use super::{AudioOutputDevice, MediaState};

    pub fn collect_media_state() -> Result<MediaState, String> {
        Ok(MediaState {
            has_session: false,
            title: String::new(),
            artist: String::new(),
            is_playing: false,
            volume: 0,
            muted: false,
            output_device: String::new(),
        })
    }

    pub fn run_media_control(_action: &str) -> Result<(), String> {
        Ok(())
    }

    pub fn apply_system_volume(level: u32) -> Result<u32, String> {
        Ok(level.min(100))
    }

    pub fn flip_system_mute() -> Result<bool, String> {
        Ok(false)
    }

    pub fn collect_audio_outputs() -> Result<Vec<AudioOutputDevice>, String> {
        Ok(Vec::new())
    }

    pub fn switch_audio_output(_device_id: &str) -> Result<(), String> {
        Err("Only supported on Windows".to_string())
    }
}

#[tauri::command]
pub async fn get_media_state() -> Result<MediaState, String> {
    tauri::async_runtime::spawn_blocking(win_impl::collect_media_state)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn media_control(action: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || win_impl::run_media_control(&action))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_system_volume(level: u32) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || win_impl::apply_system_volume(level))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn toggle_system_mute() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(win_impl::flip_system_mute)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_audio_outputs() -> Result<Vec<AudioOutputDevice>, String> {
    tauri::async_runtime::spawn_blocking(win_impl::collect_audio_outputs)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_audio_output(device_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || win_impl::switch_audio_output(&device_id))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(all(test, windows))]
mod tests {
    use super::win_impl::{read_audio_summary, ComGuard, IPolicyConfigVtbl};

    #[test]
    fn policy_config_vtable_slot_13_matches() {
        assert_eq!(
            std::mem::offset_of!(IPolicyConfigVtbl, set_default_endpoint),
            13 * std::mem::size_of::<usize>()
        );
    }

    #[test]
    fn audio_summary_does_not_panic() {
        let _com = ComGuard::init().expect("COM init");
        let (vol, _muted, _name) = read_audio_summary();
        assert!(vol <= 100);
    }
}
