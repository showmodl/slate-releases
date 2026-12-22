//! PC Power / Sleep Timer for Slate v1.8.0.
//! Uses a single lazily spawned worker parked on a Condvar (0% CPU while idle).

use serde::{Deserialize, Serialize};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

pub const MIN_DURATION_SECS: u64 = 60;
pub const MAX_DURATION_SECS: u64 = 86_400;
pub const DEFAULT_WARN_BEFORE_SECS: u64 = 180;
pub const DEFAULT_SNOOZE_MINUTES: u64 = 15;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PowerAction {
    Shutdown,
    Sleep,
    Restart,
    Hibernate,
}

impl PowerAction {
    pub fn as_str(&self) -> &'static str {
        match self {
            PowerAction::Shutdown => "shutdown",
            PowerAction::Sleep => "sleep",
            PowerAction::Restart => "restart",
            PowerAction::Hibernate => "hibernate",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerTimerStatus {
    pub active: bool,
    pub action: Option<PowerAction>,
    pub target_epoch_ms: Option<u64>,
    pub remaining_secs: u64,
    pub warn_before_secs: u64,
    pub warned: bool,
}

impl PowerTimerStatus {
    fn inactive() -> Self {
        Self {
            active: false,
            action: None,
            target_epoch_ms: None,
            remaining_secs: 0,
            warn_before_secs: 0,
            warned: false,
        }
    }
}

struct PowerTimerInner {
    active: bool,
    action: Option<PowerAction>,
    deadline: Option<Instant>,
    target_epoch_ms: Option<u64>,
    warn_before_secs: u64,
    warned: bool,
    worker_started: bool,
}

impl Default for PowerTimerInner {
    fn default() -> Self {
        Self {
            active: false,
            action: None,
            deadline: None,
            target_epoch_ms: None,
            warn_before_secs: 0,
            warned: false,
            worker_started: false,
        }
    }
}

impl PowerTimerInner {
    fn apply_start(
        &mut self,
        now: Instant,
        now_epoch_ms: u64,
        action: PowerAction,
        duration_secs: u64,
        warn_before_secs: u64,
    ) -> Result<PowerTimerStatus, String> {
        let valid_secs = validate_duration_secs(duration_secs)?;
        let clamped_warn = compute_clamped_warn_secs(valid_secs, warn_before_secs);
        self.active = true;
        self.action = Some(action);
        self.deadline = Some(now + Duration::from_secs(valid_secs));
        self.target_epoch_ms = Some(now_epoch_ms.saturating_add(valid_secs * 1000));
        self.warn_before_secs = clamped_warn;
        self.warned = false;
        Ok(self.snapshot(now))
    }

    fn apply_snooze(
        &mut self,
        now: Instant,
        now_epoch_ms: u64,
        extra_minutes: u64,
    ) -> Result<PowerTimerStatus, String> {
        if !self.active || self.action.is_none() {
            return Err("No active power timer".to_string());
        }
        let add_secs = extra_minutes.clamp(1, 720) * 60;
        let base_instant = self.deadline.unwrap_or(now).max(now);
        let new_deadline = base_instant + Duration::from_secs(add_secs);
        let rem_secs = new_deadline.saturating_duration_since(now).as_secs();
        self.deadline = Some(new_deadline);
        self.target_epoch_ms = Some(now_epoch_ms.saturating_add(rem_secs * 1000));
        self.warned = false;
        Ok(self.snapshot(now))
    }

    fn apply_cancel(&mut self) -> PowerTimerStatus {
        self.active = false;
        self.action = None;
        self.deadline = None;
        self.target_epoch_ms = None;
        self.warn_before_secs = 0;
        self.warned = false;
        PowerTimerStatus::inactive()
    }

    fn snapshot(&self, now: Instant) -> PowerTimerStatus {
        if !self.active {
            return PowerTimerStatus::inactive();
        }
        let remaining_secs = self
            .deadline
            .map(|d| d.saturating_duration_since(now).as_secs())
            .unwrap_or(0);
        PowerTimerStatus {
            active: true,
            action: self.action,
            target_epoch_ms: self.target_epoch_ms,
            remaining_secs,
            warn_before_secs: self.warn_before_secs,
            warned: self.warned,
        }
    }
}

#[derive(Clone, Default)]
pub struct PowerTimerState(Arc<(Mutex<PowerTimerInner>, Condvar)>);

pub fn validate_duration_secs(duration_secs: u64) -> Result<u64, String> {
    if !(MIN_DURATION_SECS..=MAX_DURATION_SECS).contains(&duration_secs) {
        return Err("Duration must be between 60 and 86400 seconds".to_string());
    }
    Ok(duration_secs)
}

pub fn compute_clamped_warn_secs(duration_secs: u64, requested_warn_secs: u64) -> u64 {
    if requested_warn_secs == 0 || duration_secs <= 60 {
        return 0;
    }
    if requested_warn_secs >= duration_secs {
        return duration_secs / 2;
    }
    requested_warn_secs
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn emit_status(app: &tauri::AppHandle, status: &PowerTimerStatus) {
    let _ = app.emit("slate://power-timer-changed", status);
}

#[cfg(windows)]
fn execute_power_action(action: PowerAction) {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    use windows::Win32::Foundation::BOOLEAN;
    use windows::Win32::System::Power::SetSuspendState;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    match action {
        PowerAction::Shutdown => {
            let _ = Command::new("shutdown")
                .args(["/s", "/t", "0"])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
        }
        PowerAction::Restart => {
            let _ = Command::new("shutdown")
                .args(["/r", "/t", "0"])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
        }
        PowerAction::Sleep => {
            let _ = unsafe { SetSuspendState(BOOLEAN(0), BOOLEAN(0), BOOLEAN(0)) };
        }
        PowerAction::Hibernate => {
            let _ = unsafe { SetSuspendState(BOOLEAN(1), BOOLEAN(0), BOOLEAN(0)) };
        }
    }
}

#[cfg(not(windows))]
fn execute_power_action(_action: PowerAction) {}

fn ensure_worker_started(app: &tauri::AppHandle, inner: &mut PowerTimerInner, shared: &Arc<(Mutex<PowerTimerInner>, Condvar)>) {
    if inner.worker_started {
        return;
    }
    inner.worker_started = true;
    let app_handle = app.clone();
    let shared_clone = Arc::clone(shared);

    std::thread::Builder::new()
        .name("slate-power-timer".to_string())
        .spawn(move || {
            let (lock, cvar) = &*shared_clone;
            loop {
                let mut guard = match lock.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };

                if !guard.active {
                    guard = match cvar.wait(guard) {
                        Ok(g) => g,
                        Err(_) => return,
                    };
                    if !guard.active {
                        continue;
                    }
                }

                let (Some(deadline), Some(action)) = (guard.deadline, guard.action) else {
                    guard.apply_cancel();
                    continue;
                };

                let now = Instant::now();
                let remaining = deadline.saturating_duration_since(now);

                if remaining.is_zero() {
                    let inactive = guard.apply_cancel();
                    drop(guard);
                    emit_status(&app_handle, &inactive);
                    execute_power_action(action);
                    continue;
                }

                if !guard.warned && guard.warn_before_secs > 0 {
                    let warn_dur = Duration::from_secs(guard.warn_before_secs);
                    if remaining <= warn_dur {
                        guard.warned = true;
                        let target_ms = guard.target_epoch_ms.unwrap_or_else(now_epoch_ms);
                        let status = guard.snapshot(now);
                        let toast_ms = remaining.as_millis().clamp(15_000, 300_000) as u64;
                        let rem_secs = remaining.as_secs().max(1);
                        drop(guard);
                        emit_status(&app_handle, &status);
                        crate::island::push_power_warning(
                            &app_handle,
                            action.as_str(),
                            rem_secs,
                            target_ms,
                            toast_ms,
                        );
                        continue;
                    }
                    let wait_until_warn = remaining.saturating_sub(warn_dur);
                    let _ = cvar.wait_timeout(guard, wait_until_warn);
                } else {
                    let _ = cvar.wait_timeout(guard, remaining);
                }
            }
        })
        .ok();
}

pub fn snooze_from_island(
    app: &tauri::AppHandle,
    extra_minutes: u64,
) -> Result<PowerTimerStatus, String> {
    let state = app
        .try_state::<PowerTimerState>()
        .ok_or_else(|| "PowerTimerState unavailable".to_string())?;
    let (lock, cvar) = &*state.0;
    let status = {
        let mut guard = lock
            .lock()
            .map_err(|_| "PowerTimerState lock poisoned".to_string())?;
        let st = guard.apply_snooze(Instant::now(), now_epoch_ms(), extra_minutes)?;
        ensure_worker_started(app, &mut guard, &state.0);
        st
    };
    cvar.notify_all();
    emit_status(app, &status);
    Ok(status)
}

pub fn cancel_from_island(app: &tauri::AppHandle) -> Result<PowerTimerStatus, String> {
    let state = app
        .try_state::<PowerTimerState>()
        .ok_or_else(|| "PowerTimerState unavailable".to_string())?;
    let (lock, cvar) = &*state.0;
    let status = {
        let mut guard = lock
            .lock()
            .map_err(|_| "PowerTimerState lock poisoned".to_string())?;
        guard.apply_cancel()
    };
    cvar.notify_all();
    emit_status(app, &status);
    Ok(status)
}

#[tauri::command]
pub fn get_power_timer_status(state: tauri::State<'_, PowerTimerState>) -> PowerTimerStatus {
    let (lock, _) = &*state.0;
    lock.lock()
        .map(|g| g.snapshot(Instant::now()))
        .unwrap_or_else(|_| PowerTimerStatus::inactive())
}

#[tauri::command]
pub fn start_power_timer(
    app: tauri::AppHandle,
    state: tauri::State<'_, PowerTimerState>,
    action: PowerAction,
    duration_secs: u64,
    warn_before_secs: Option<u64>,
) -> Result<PowerTimerStatus, String> {
    let (lock, cvar) = &*state.0;
    let status = {
        let mut guard = lock
            .lock()
            .map_err(|_| "PowerTimerState lock poisoned".to_string())?;
        let st = guard.apply_start(
            Instant::now(),
            now_epoch_ms(),
            action,
            duration_secs,
            warn_before_secs.unwrap_or(DEFAULT_WARN_BEFORE_SECS),
        )?;
        ensure_worker_started(&app, &mut guard, &state.0);
        st
    };
    cvar.notify_all();
    emit_status(&app, &status);
    Ok(status)
}

#[tauri::command]
pub fn snooze_power_timer(
    app: tauri::AppHandle,
    state: tauri::State<'_, PowerTimerState>,
    extra_minutes: Option<u64>,
) -> Result<PowerTimerStatus, String> {
    let (lock, cvar) = &*state.0;
    let status = {
        let mut guard = lock
            .lock()
            .map_err(|_| "PowerTimerState lock poisoned".to_string())?;
        let st = guard.apply_snooze(
            Instant::now(),
            now_epoch_ms(),
            extra_minutes.unwrap_or(DEFAULT_SNOOZE_MINUTES),
        )?;
        ensure_worker_started(&app, &mut guard, &state.0);
        st
    };
    cvar.notify_all();
    emit_status(&app, &status);
    Ok(status)
}

#[tauri::command]
pub fn cancel_power_timer(
    app: tauri::AppHandle,
    state: tauri::State<'_, PowerTimerState>,
) -> Result<PowerTimerStatus, String> {
    let (lock, cvar) = &*state.0;
    let status = {
        let mut guard = lock
            .lock()
            .map_err(|_| "PowerTimerState lock poisoned".to_string())?;
        guard.apply_cancel()
    };
    cvar.notify_all();
    emit_status(&app, &status);
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::{
        compute_clamped_warn_secs, validate_duration_secs, PowerAction, PowerTimerInner,
    };
    use std::time::Instant;

    #[test]
    fn clamps_warn_before_secs_safely() {
        assert_eq!(compute_clamped_warn_secs(60, 180), 0);
        assert_eq!(compute_clamped_warn_secs(1800, 0), 0);
        assert_eq!(compute_clamped_warn_secs(120, 180), 60);
        assert_eq!(compute_clamped_warn_secs(180, 180), 90);
        assert_eq!(compute_clamped_warn_secs(1800, 180), 180);
    }

    #[test]
    fn validates_duration_bounds() {
        assert!(validate_duration_secs(0).is_err());
        assert!(validate_duration_secs(59).is_err());
        assert_eq!(validate_duration_secs(60).unwrap(), 60);
        assert_eq!(validate_duration_secs(3600).unwrap(), 3600);
        assert_eq!(validate_duration_secs(86_400).unwrap(), 86_400);
        assert!(validate_duration_secs(86_401).is_err());
    }

    #[test]
    fn start_snooze_and_cancel_state_transitions_work() {
        let mut inner = PowerTimerInner::default();
        let t0 = Instant::now();
        let e0 = 1_700_000_000_000u64;

        let started = inner
            .apply_start(t0, e0, PowerAction::Sleep, 900, 180)
            .unwrap();
        assert!(started.active);
        assert_eq!(started.action, Some(PowerAction::Sleep));
        assert_eq!(started.warn_before_secs, 180);
        assert!(!started.warned);
        assert_eq!(started.target_epoch_ms, Some(e0 + 900_000));

        inner.warned = true;
        let snoozed = inner.apply_snooze(t0, e0, 15).unwrap();
        assert!(snoozed.active);
        assert!(!snoozed.warned);
        assert_eq!(snoozed.remaining_secs, 1800);
        assert_eq!(snoozed.target_epoch_ms, Some(e0 + 1_800_000));

        let cancelled = inner.apply_cancel();
        assert!(!cancelled.active);
        assert!(cancelled.action.is_none());
        assert!(cancelled.target_epoch_ms.is_none());
        assert!(inner.apply_snooze(t0, e0, 15).is_err());
    }
}
