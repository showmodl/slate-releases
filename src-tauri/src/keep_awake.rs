//! Thread-bound Win32 Keep Awake (`SetThreadExecutionState`) controller.
//! Uses at most one dedicated sleeping OS thread waiting on `mpsc::Receiver::recv` /
//! `recv_timeout` (strictly 0% idle CPU, zero polling) so execution state is set and
//! cleared on the exact same thread.

use serde::{Deserialize, Serialize};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Mutex;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

pub const KEEP_AWAKE_EVENT: &str = "keep-awake-changed";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeepAwakeMode {
    Off,
    Timed(Duration),
    Indefinite,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeepAwakePayload {
    pub active: bool,
    pub mode: String,
    pub expires_at_ms: Option<u64>,
}

impl KeepAwakePayload {
    fn off() -> Self {
        Self {
            active: false,
            mode: "off".to_string(),
            expires_at_ms: None,
        }
    }
}

pub fn parse_keep_awake_mode(raw: &str) -> Result<(KeepAwakeMode, &'static str), String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "off" => Ok((KeepAwakeMode::Off, "off")),
        "30m" => Ok((KeepAwakeMode::Timed(Duration::from_secs(30 * 60)), "30m")),
        "1h" => Ok((KeepAwakeMode::Timed(Duration::from_secs(60 * 60)), "1h")),
        "2h" => Ok((KeepAwakeMode::Timed(Duration::from_secs(120 * 60)), "2h")),
        "indefinite" => Ok((KeepAwakeMode::Indefinite, "indefinite")),
        _ => Err("invalid_keep_awake_mode".to_string()),
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

enum WorkerCmd {
    Update {
        deadline: Option<Instant>,
        generation: u64,
    },
    Stop,
}

struct Inner {
    status: KeepAwakePayload,
    tx: Option<mpsc::Sender<WorkerCmd>>,
    handle: Option<JoinHandle<()>>,
    generation: u64,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            status: KeepAwakePayload::off(),
            tx: None,
            handle: None,
            generation: 0,
        }
    }
}

#[derive(Default)]
pub struct KeepAwakeState(Mutex<Inner>);

impl Drop for KeepAwakeState {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(tx) = guard.tx.take() {
                let _ = tx.send(WorkerCmd::Stop);
            }
            if let Some(handle) = guard.handle.take() {
                let _ = handle.join();
            }
        }
    }
}

struct ExecutionStateGuard;

impl ExecutionStateGuard {
    fn activate() -> Self {
        #[cfg(windows)]
        unsafe {
            use windows::Win32::System::Power::{
                SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
            };
            let _ = SetThreadExecutionState(
                ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED,
            );
        }
        Self
    }
}

impl Drop for ExecutionStateGuard {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS};
            let _ = SetThreadExecutionState(ES_CONTINUOUS);
        }
    }
}

fn spawn_keep_awake_thread(
    app: tauri::AppHandle,
    initial_deadline: Option<Instant>,
    initial_gen: u64,
) -> Result<(mpsc::Sender<WorkerCmd>, JoinHandle<()>), String> {
    let (tx, rx) = mpsc::channel::<WorkerCmd>();
    let handle = thread::Builder::new()
        .name("slate-keep-awake".to_string())
        .spawn(move || {
            let _exec_guard = ExecutionStateGuard::activate();
            let mut deadline = initial_deadline;
            let mut generation = initial_gen;

            loop {
                match deadline {
                    Some(dl) => {
                        let remaining = dl.saturating_duration_since(Instant::now());
                        if remaining.is_zero() {
                            finish_expired_session(&app, generation);
                            break;
                        }
                        match rx.recv_timeout(remaining) {
                            Ok(WorkerCmd::Update {
                                deadline: next_dl,
                                generation: next_gen,
                            }) => {
                                deadline = next_dl;
                                generation = next_gen;
                            }
                            Ok(WorkerCmd::Stop) | Err(RecvTimeoutError::Disconnected) => break,
                            Err(RecvTimeoutError::Timeout) => {
                                finish_expired_session(&app, generation);
                                break;
                            }
                        }
                    }
                    None => match rx.recv() {
                        Ok(WorkerCmd::Update {
                            deadline: next_dl,
                            generation: next_gen,
                        }) => {
                            deadline = next_dl;
                            generation = next_gen;
                        }
                        Ok(WorkerCmd::Stop) | Err(_) => break,
                    },
                }
            }
            // `_exec_guard` drops here on the exact same thread, restoring ES_CONTINUOUS.
        })
        .map_err(|e| format!("Failed to spawn keep-awake thread: {e}"))?;

    Ok((tx, handle))
}

fn finish_expired_session(app: &tauri::AppHandle, expected_gen: u64) {
    let should_notify = {
        let Some(state) = app.try_state::<KeepAwakeState>() else {
            return;
        };
        let Ok(mut guard) = state.0.lock() else {
            return;
        };
        if guard.generation != expected_gen {
            false
        } else {
            guard.status = KeepAwakePayload::off();
            guard.tx = None;
            // Clear handle; OS reaps thread right after this function returns.
            let _ = guard.handle.take();
            true
        }
    };

    if should_notify {
        let off = KeepAwakePayload::off();
        let _ = app.emit(KEEP_AWAKE_EVENT, &off);
        crate::island::push_keep_awake_finished_toast(app);
    }
}

pub fn shutdown_keep_awake(app: &tauri::AppHandle) {
    let handle_to_join = {
        let Some(state) = app.try_state::<KeepAwakeState>() else {
            return;
        };
        let Ok(mut guard) = state.0.lock() else {
            return;
        };
        guard.generation = guard.generation.wrapping_add(1);
        guard.status = KeepAwakePayload::off();
        if let Some(tx) = guard.tx.take() {
            let _ = tx.send(WorkerCmd::Stop);
        }
        guard.handle.take()
    };

    if let Some(handle) = handle_to_join {
        let _ = handle.join();
    }
}

#[tauri::command]
pub fn keep_awake_get(state: tauri::State<'_, KeepAwakeState>) -> KeepAwakePayload {
    state
        .0
        .lock()
        .map(|g| g.status.clone())
        .unwrap_or_else(|_| KeepAwakePayload::off())
}

#[tauri::command]
pub fn keep_awake_set(
    app: tauri::AppHandle,
    state: tauri::State<'_, KeepAwakeState>,
    mode: String,
) -> Result<KeepAwakePayload, String> {
    let (parsed, mode_str) = parse_keep_awake_mode(&mode)?;

    let (payload, old_handle) = {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "KeepAwakeState lock poisoned".to_string())?;
        guard.generation = guard.generation.wrapping_add(1);
        let cur_gen = guard.generation;

        match parsed {
            KeepAwakeMode::Off => {
                if let Some(tx) = guard.tx.take() {
                    let _ = tx.send(WorkerCmd::Stop);
                }
                let old = guard.handle.take();
                guard.status = KeepAwakePayload::off();
                (guard.status.clone(), old)
            }
            KeepAwakeMode::Timed(dur) => {
                let deadline = Instant::now() + dur;
                let expires_at_ms = now_epoch_ms().saturating_add(dur.as_millis() as u64);
                let mut old = None;
                let reused = guard
                    .tx
                    .as_ref()
                    .is_some_and(|tx| {
                        tx.send(WorkerCmd::Update {
                            deadline: Some(deadline),
                            generation: cur_gen,
                        })
                        .is_ok()
                    });
                if !reused {
                    guard.tx = None;
                    old = guard.handle.take();
                    let (tx, handle) =
                        spawn_keep_awake_thread(app.clone(), Some(deadline), cur_gen)?;
                    guard.tx = Some(tx);
                    guard.handle = Some(handle);
                }
                guard.status = KeepAwakePayload {
                    active: true,
                    mode: mode_str.to_string(),
                    expires_at_ms: Some(expires_at_ms),
                };
                (guard.status.clone(), old)
            }
            KeepAwakeMode::Indefinite => {
                let mut old = None;
                let reused = guard
                    .tx
                    .as_ref()
                    .is_some_and(|tx| {
                        tx.send(WorkerCmd::Update {
                            deadline: None,
                            generation: cur_gen,
                        })
                        .is_ok()
                    });
                if !reused {
                    guard.tx = None;
                    old = guard.handle.take();
                    let (tx, handle) = spawn_keep_awake_thread(app.clone(), None, cur_gen)?;
                    guard.tx = Some(tx);
                    guard.handle = Some(handle);
                }
                guard.status = KeepAwakePayload {
                    active: true,
                    mode: mode_str.to_string(),
                    expires_at_ms: None,
                };
                (guard.status.clone(), old)
            }
        }
    };

    if let Some(handle) = old_handle {
        let _ = handle.join();
    }

    let _ = app.emit(KEEP_AWAKE_EVENT, &payload);
    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::{parse_keep_awake_mode, KeepAwakeMode};
    use std::time::Duration;

    #[test]
    fn parses_keep_awake_modes_and_durations() {
        assert_eq!(parse_keep_awake_mode("off").unwrap(), (KeepAwakeMode::Off, "off"));
        assert_eq!(
            parse_keep_awake_mode("30m").unwrap(),
            (KeepAwakeMode::Timed(Duration::from_secs(1800)), "30m")
        );
        assert_eq!(
            parse_keep_awake_mode(" 1H ").unwrap(),
            (KeepAwakeMode::Timed(Duration::from_secs(3600)), "1h")
        );
        assert_eq!(
            parse_keep_awake_mode("2h").unwrap(),
            (KeepAwakeMode::Timed(Duration::from_secs(7200)), "2h")
        );
        assert_eq!(
            parse_keep_awake_mode("indefinite").unwrap(),
            (KeepAwakeMode::Indefinite, "indefinite")
        );
        assert!(parse_keep_awake_mode("").is_err());
        assert!(parse_keep_awake_mode("5h").is_err());
        assert!(parse_keep_awake_mode("invalid").is_err());
    }
}
