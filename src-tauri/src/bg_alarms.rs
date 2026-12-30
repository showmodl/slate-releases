//! Lightweight Condvar-parked background alarm scheduler (0% CPU while idle).
//! Fires Pomodoro, Deadline, and Habit reminder toasts directly to Dynamic Island
//! even when the `main` WebView2 is frozen via `TrySuspend()`.

use serde::{Deserialize, Serialize};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

const MAX_FIRED_BUFFER: usize = 64;
const MAX_WAIT_CHUNK_MS: u64 = 3_600_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundAlarm {
    pub id: String,
    pub kind: String,
    pub fire_at_epoch_ms: u64,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub payload: Option<serde_json::Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FiredAlarmRecord {
    pub id: String,
    pub kind: String,
    pub fire_at_epoch_ms: u64,
    pub fired_at_epoch_ms: u64,
    pub payload: Option<serde_json::Value>,
}

#[derive(Default)]
struct BgAlarmsInner {
    alarms: Vec<BackgroundAlarm>,
    fired: Vec<FiredAlarmRecord>,
    worker_started: bool,
}

impl BgAlarmsInner {
    fn apply_sync(&mut self, kind_filter: Option<&str>, incoming: Vec<BackgroundAlarm>) {
        if let Some(k) = kind_filter {
            self.alarms.retain(|a| a.kind != k);
        } else {
            self.alarms.clear();
        }

        for mut alarm in incoming {
            let clean_id = alarm.id.trim().to_string();
            let clean_kind = kind_filter
                .map(|k| k.to_string())
                .unwrap_or_else(|| alarm.kind.trim().to_ascii_lowercase());
            if clean_id.is_empty() || clean_kind.is_empty() || alarm.fire_at_epoch_ms == 0 {
                continue;
            }
            alarm.id = clean_id;
            alarm.kind = clean_kind;
            self.alarms
                .retain(|existing| !(existing.kind == alarm.kind && existing.id == alarm.id));
            self.alarms.push(alarm);
        }

        self.alarms.sort_by_key(|a| a.fire_at_epoch_ms);
    }

    fn next_fire_epoch_ms(&self) -> Option<u64> {
        self.alarms.first().map(|a| a.fire_at_epoch_ms)
    }

    fn pop_due(&mut self, now_ms: u64) -> Vec<(BackgroundAlarm, FiredAlarmRecord)> {
        let mut due = Vec::new();
        let mut keep = Vec::with_capacity(self.alarms.len());
        for alarm in self.alarms.drain(..) {
            if alarm.fire_at_epoch_ms <= now_ms {
                let rec = FiredAlarmRecord {
                    id: alarm.id.clone(),
                    kind: alarm.kind.clone(),
                    fire_at_epoch_ms: alarm.fire_at_epoch_ms,
                    fired_at_epoch_ms: now_ms,
                    payload: alarm.payload.clone(),
                };
                self.fired.push(rec.clone());
                due.push((alarm, rec));
            } else {
                keep.push(alarm);
            }
        }
        self.alarms = keep;
        if self.fired.len() > MAX_FIRED_BUFFER {
            let overflow = self.fired.len() - MAX_FIRED_BUFFER;
            self.fired.drain(0..overflow);
        }
        due
    }

    fn drain_fired(&mut self) -> Vec<FiredAlarmRecord> {
        std::mem::take(&mut self.fired)
    }
}

#[derive(Clone, Default)]
pub struct BgAlarmsState(Arc<(Mutex<BgAlarmsInner>, Condvar)>);

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn dispatch_alarm_toast(app: &tauri::AppHandle, alarm: &BackgroundAlarm) -> Result<(), String> {
    match alarm.kind.as_str() {
        "pomodoro" => {
            let phase = alarm
                .payload
                .as_ref()
                .and_then(|p| p.get("phase"))
                .and_then(|v| v.as_str())
                .unwrap_or("focus")
                .to_string();
            crate::island::push_pomodoro_toast(
                app.clone(),
                phase,
                alarm.title.clone(),
                alarm.body.clone(),
            )
        }
        "deadline" => {
            let toast_kind = alarm
                .payload
                .as_ref()
                .and_then(|p| p.get("toastKind"))
                .and_then(|v| v.as_str())
                .unwrap_or("deadline_reminder")
                .to_string();
            crate::island::push_deadline_toast(
                app.clone(),
                toast_kind,
                alarm.title.clone(),
                alarm.body.clone(),
            )
        }
        "habit" => {
            let payload = crate::island::IslandNotificationPayload {
                id: format!("habit-rem-{}", alarm.id),
                kind: "info".to_string(),
                title: alarm.title.clone(),
                subtitle: alarm.body.clone(),
                urgency: "normal".to_string(),
                duration_ms: 5500,
                sound: "normal".to_string(),
                interactive: false,
                actions: Vec::new(),
                ocr_text: None,
                detected_url: None,
                accent_color: None,
            };
            crate::island::push_notification_internal(app, payload)
        }
        _ => {
            let payload = crate::island::IslandNotificationPayload {
                id: format!("alarm-{}", alarm.id),
                kind: "info".to_string(),
                title: alarm.title.clone(),
                subtitle: alarm.body.clone(),
                urgency: "normal".to_string(),
                duration_ms: 4800,
                sound: "normal".to_string(),
                interactive: false,
                actions: Vec::new(),
                ocr_text: None,
                detected_url: None,
                accent_color: None,
            };
            crate::island::push_notification_internal(app, payload)
        }
    }
}

fn ensure_worker_started(app: &tauri::AppHandle, state: &BgAlarmsState) {
    let (lock, _) = &*state.0;
    let should_spawn = match lock.lock() {
        Ok(mut inner) => {
            if inner.worker_started {
                false
            } else {
                inner.worker_started = true;
                true
            }
        }
        Err(_) => return,
    };
    if !should_spawn {
        return;
    }

    let app_handle = app.clone();
    let shared = Arc::clone(&state.0);
    let spawned = std::thread::Builder::new()
        .name("slate-bg-alarms".to_string())
        .spawn(move || {
            let (lock, cvar) = &*shared;
            loop {
                let due = {
                    let mut guard = match lock.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    loop {
                        let now_ms = now_epoch_ms();
                        let Some(next_ms) = guard.next_fire_epoch_ms() else {
                            guard = match cvar.wait(guard) {
                                Ok(g) => g,
                                Err(p) => p.into_inner(),
                            };
                            continue;
                        };
                        if next_ms <= now_ms {
                            break guard.pop_due(now_ms);
                        }
                        let wait_ms = (next_ms - now_ms).min(MAX_WAIT_CHUNK_MS);
                        let (next_guard, _) =
                            match cvar.wait_timeout(guard, Duration::from_millis(wait_ms)) {
                                Ok(res) => res,
                                Err(p) => p.into_inner(),
                            };
                        guard = next_guard;
                    }
                };

                for (alarm, record) in due {
                    let delay_ms = now_epoch_ms().saturating_sub(alarm.fire_at_epoch_ms);
                    crate::diagnostics::record_info(
                        "alarms",
                        format!(
                            "Fired alarm kind={} id={} (delay={}ms)",
                            alarm.kind, alarm.id, delay_ms
                        ),
                    );
                    if let Err(err) = dispatch_alarm_toast(&app_handle, &alarm) {
                        crate::diagnostics::record_error(
                            "alarms",
                            format!(
                                "Failed to show alarm toast kind={} id={}: {err}",
                                alarm.kind, alarm.id
                            ),
                        );
                    }
                    if crate::media_audio::is_main_window_visible()
                        && !crate::power_mem::is_main_suspended()
                    {
                        let _ = app_handle.emit_to("main", "slate:bg-alarm-fired", &record);
                    }
                }
            }
        });

    if spawned.is_err()
        && let Ok(mut inner) = lock.lock()
    {
        inner.worker_started = false;
    }
}

pub fn drain_fired_alarms(app: &tauri::AppHandle) -> Vec<FiredAlarmRecord> {
    let Some(state) = app.try_state::<BgAlarmsState>() else {
        return Vec::new();
    };
    let (lock, _) = &*state.0;
    lock.lock()
        .map(|mut g| g.drain_fired())
        .unwrap_or_default()
}

#[tauri::command]
pub fn sync_background_alarms(
    app: tauri::AppHandle,
    state: tauri::State<'_, BgAlarmsState>,
    kind: Option<String>,
    alarms: Vec<BackgroundAlarm>,
) -> Result<usize, String> {
    ensure_worker_started(&app, &state);
    let clean_kind = kind
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());

    let incoming_len = alarms.len();
    let (lock, cvar) = &*state.0;
    let (prev_count, count, next_fire_ms) = {
        let mut inner = lock.lock().map_err(|_| "BgAlarmsState lock poisoned".to_string())?;
        let prev = match clean_kind.as_deref() {
            Some(k) => inner.alarms.iter().filter(|a| a.kind == k).count(),
            None => inner.alarms.len(),
        };
        inner.apply_sync(clean_kind.as_deref(), alarms);
        (prev, inner.alarms.len(), inner.next_fire_epoch_ms())
    };
    if incoming_len > 0 || prev_count > 0 {
        let kind_label = clean_kind.as_deref().unwrap_or("all");
        let next_info = match next_fire_ms {
            Some(ms) => {
                let secs = ms.saturating_sub(now_epoch_ms()) / 1000;
                format!("next_in={secs}s")
            }
            None => "next_in=none".to_string(),
        };
        crate::diagnostics::record_info(
            "alarms",
            format!(
                "Synced alarms kind={kind_label} count={incoming_len} (prev={prev_count}, total={count}, {next_info})"
            ),
        );
    }
    cvar.notify_all();
    Ok(count)
}

#[tauri::command]
pub fn drain_fired_background_alarms(
    state: tauri::State<'_, BgAlarmsState>,
) -> Result<Vec<FiredAlarmRecord>, String> {
    let (lock, _) = &*state.0;
    let mut inner = lock.lock().map_err(|_| "BgAlarmsState lock poisoned".to_string())?;
    Ok(inner.drain_fired())
}

#[cfg(test)]
mod tests {
    use super::{BackgroundAlarm, BgAlarmsInner};

    fn mk_alarm(id: &str, kind: &str, at: u64) -> BackgroundAlarm {
        BackgroundAlarm {
            id: id.to_string(),
            kind: kind.to_string(),
            fire_at_epoch_ms: at,
            title: format!("Title {id}"),
            body: format!("Body {id}"),
            payload: None,
        }
    }

    #[test]
    fn sync_replaces_single_category_without_touching_others() {
        let mut inner = BgAlarmsInner::default();
        inner.apply_sync(None, vec![mk_alarm("p1", "pomodoro", 5000), mk_alarm("h1", "habit", 3000)]);
        assert_eq!(inner.next_fire_epoch_ms(), Some(3000));

        inner.apply_sync(Some("pomodoro"), vec![mk_alarm("p2", "pomodoro", 2000)]);
        assert_eq!(inner.alarms.len(), 2);
        assert_eq!(inner.next_fire_epoch_ms(), Some(2000));
        assert!(inner.alarms.iter().any(|a| a.id == "h1"));
        assert!(!inner.alarms.iter().any(|a| a.id == "p1"));
    }

    #[test]
    fn next_fire_and_cancel_work_accurately() {
        let mut inner = BgAlarmsInner::default();
        inner.apply_sync(Some("deadline"), vec![mk_alarm("d1", "deadline", 9000), mk_alarm("d2", "deadline", 4000)]);
        assert_eq!(inner.next_fire_epoch_ms(), Some(4000));

        // Passing empty array cancels that category.
        inner.apply_sync(Some("deadline"), Vec::new());
        assert_eq!(inner.next_fire_epoch_ms(), None);
    }

    #[test]
    fn pop_due_records_fired_buffer_and_drains_cleanly() {
        let mut inner = BgAlarmsInner::default();
        inner.apply_sync(
            None,
            vec![
                mk_alarm("a1", "habit", 1000),
                mk_alarm("a2", "pomodoro", 2000),
                mk_alarm("a3", "deadline", 5000),
            ],
        );

        let due = inner.pop_due(2500);
        assert_eq!(due.len(), 2);
        assert_eq!(inner.next_fire_epoch_ms(), Some(5000));

        let fired = inner.drain_fired();
        assert_eq!(fired.len(), 2);
        assert_eq!(fired[0].id, "a1");
        assert_eq!(fired[1].id, "a2");
        assert!(inner.drain_fired().is_empty());
    }

    #[test]
    fn adding_earlier_alarm_updates_next_fire_and_preserves_text() {
        let mut inner = BgAlarmsInner::default();
        inner.apply_sync(Some("pomodoro"), vec![mk_alarm("late", "pomodoro", 10_000)]);
        assert_eq!(inner.next_fire_epoch_ms(), Some(10_000));

        inner.apply_sync(Some("habit"), vec![mk_alarm("early", "habit", 2_000)]);
        assert_eq!(inner.next_fire_epoch_ms(), Some(2_000));

        let due = inner.pop_due(2_500);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].0.id, "early");
        assert!(!due[0].0.title.is_empty());
        assert!(!due[0].0.body.is_empty());
        assert_eq!(inner.next_fire_epoch_ms(), Some(10_000));
    }
}
