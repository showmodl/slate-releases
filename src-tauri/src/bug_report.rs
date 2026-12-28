use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::diagnostics::{build_compact_report_for_app, FrontendDiagnosticsMeta};

pub const WORKER_URL: &str = "https://slate-reports.udtherud.workers.dev";
pub const REQUEST_TIMEOUT_SECS: u64 = 15;
pub const WORKER_HARD_LIMIT_BYTES: usize = 65_536;
pub const PAYLOAD_TARGET_MAX_BYTES: usize = 60_000;
pub const COOLDOWN_SECS: i64 = 600;
pub const DAILY_WINDOW_SECS: i64 = 86_400;
pub const DAILY_MAX_REPORTS: usize = 3;
pub const DEDUP_WINDOW_SECS: i64 = 3_600;
const MIN_DESC_CHARS: usize = 15;
const MAX_DESC_CHARS: usize = 2_000;
const MIN_UNIQUE_CHARS: usize = 5;
const MAX_CONSECUTIVE_REPEAT: usize = 10;
const STATE_FILENAME: &str = "report-state.json";
const VALID_CATEGORIES: &[&str] = &["mic_audio", "games", "ui", "crash", "other"];

static STATE_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn io_lock() -> &'static Mutex<()> {
    STATE_IO_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BugReportPayload {
    pub app: String,
    pub version: String,
    pub category: String,
    pub description: String,
    pub diagnostic: String,
    pub timestamp: i64,
    pub nonce: String,
    pub hash: String,
    pub client_id: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SentHashEntry {
    pub hash: String,
    pub ts: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BugReportState {
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub sent_timestamps: Vec<i64>,
    #[serde(default)]
    pub recent_hashes: Vec<SentHashEntry>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BugReportStatus {
    pub can_send: bool,
    pub cooldown_remaining_secs: u64,
    pub remaining_today: usize,
    pub limit_reason: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitBugReportResult {
    pub ok: bool,
    pub error_code: Option<String>,
    pub retry_after_secs: Option<u64>,
    pub status: BugReportStatus,
}

fn current_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_hex(input: &[u8]) -> String {
    let digest = Sha256::digest(input);
    hex_encode_lower(&digest)
}

pub fn solve_pow(timestamp: i64, version: &str, category: &str) -> (String, String) {
    let mut nonce: u64 = 1;
    loop {
        let preimage = format!("slate:{timestamp}:{nonce}:{version}:{category}");
        let digest = Sha256::digest(preimage.as_bytes());
        if digest[0] == 0x00 && digest[1] == 0x00 {
            return (nonce.to_string(), hex_encode_lower(&digest));
        }
        nonce = nonce.wrapping_add(1);
    }
}

pub fn validate_report_input(
    category: &str,
    raw_description: &str,
) -> Result<(String, String), &'static str> {
    let cat = category.trim();
    if !VALID_CATEGORIES.contains(&cat) {
        return Err("invalid_category");
    }

    let trimmed = raw_description.trim();
    if trimmed.chars().count() > MAX_DESC_CHARS {
        return Err("invalid_description");
    }

    let mut non_ws_count: usize = 0;
    let mut unique_chars: HashSet<char> = HashSet::new();
    for ch in trimmed.chars() {
        if !ch.is_whitespace() {
            non_ws_count += 1;
            for lc in ch.to_lowercase() {
                unique_chars.insert(lc);
            }
        }
    }
    if non_ws_count < MIN_DESC_CHARS || unique_chars.len() < MIN_UNIQUE_CHARS {
        return Err("invalid_description");
    }

    let mut prev: Option<char> = None;
    let mut run: usize = 0;
    for ch in trimmed.chars() {
        let folded = ch.to_lowercase().next().unwrap_or(ch);
        if Some(folded) == prev {
            run += 1;
            if run >= MAX_CONSECUTIVE_REPEAT {
                return Err("invalid_description");
            }
        } else {
            prev = Some(folded);
            run = 1;
        }
    }

    Ok((cat.to_string(), trimmed.to_string()))
}

pub fn compute_dedup_hash(category: &str, description: &str) -> String {
    let normalized: String = description
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    sha256_hex(format!("{category}:{normalized}").as_bytes())
}

fn generate_client_id() -> String {
    let mut buf = [0u8; 16];
    if getrandom::fill(&mut buf).is_ok() {
        return hex_encode_lower(&buf);
    }
    let fallback = format!(
        "fallback:{}:{}",
        current_epoch_secs(),
        std::process::id()
    );
    sha256_hex(fallback.as_bytes())[..32].to_string()
}

pub fn prune_state(state: &mut BugReportState, now: i64) {
    state
        .sent_timestamps
        .retain(|&ts| ts <= now + 60 && now.saturating_sub(ts) < DAILY_WINDOW_SECS);
    state.sent_timestamps.sort_unstable();
    state
        .recent_hashes
        .retain(|h| h.ts <= now + 60 && now.saturating_sub(h.ts) < DEDUP_WINDOW_SECS);
}

pub fn compute_status(state: &BugReportState, now: i64) -> BugReportStatus {
    let mut active_ts: Vec<i64> = state
        .sent_timestamps
        .iter()
        .copied()
        .filter(|&ts| ts <= now + 60 && now.saturating_sub(ts) < DAILY_WINDOW_SECS)
        .collect();
    active_ts.sort_unstable();

    let remaining_today = DAILY_MAX_REPORTS.saturating_sub(active_ts.len());

    let cooldown_left = active_ts
        .last()
        .map(|&last| (last + COOLDOWN_SECS - now).max(0) as u64)
        .unwrap_or(0);

    let daily_left = if active_ts.len() >= DAILY_MAX_REPORTS {
        let oldest = active_ts[active_ts.len() - DAILY_MAX_REPORTS];
        (oldest + DAILY_WINDOW_SECS - now).max(1) as u64
    } else {
        0
    };

    let (can_send, cooldown_remaining_secs, limit_reason) = if daily_left > 0 {
        (false, daily_left.max(cooldown_left), Some("daily_limit".to_string()))
    } else if cooldown_left > 0 {
        (false, cooldown_left, Some("cooldown".to_string()))
    } else {
        (true, 0, None)
    };

    BugReportStatus {
        can_send,
        cooldown_remaining_secs,
        remaining_today,
        limit_reason,
    }
}

pub fn check_local_limits(
    state: &BugReportState,
    now: i64,
    dedup_hash: &str,
) -> Result<(), (&'static str, u64)> {
    let status = compute_status(state, now);
    if !status.can_send {
        return Err(("rate_limited", status.cooldown_remaining_secs));
    }
    if state
        .recent_hashes
        .iter()
        .any(|h| h.hash == dedup_hash && h.ts <= now + 60 && now.saturating_sub(h.ts) < DEDUP_WINDOW_SECS)
    {
        return Err(("duplicate_report", 0));
    }
    Ok(())
}

pub fn record_successful_send(state: &mut BugReportState, now: i64, dedup_hash: String) {
    prune_state(state, now);
    state.sent_timestamps.push(now);
    state.recent_hashes.push(SentHashEntry {
        hash: dedup_hash,
        ts: now,
    });
}

fn state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(crate::storage::active_data_dir(app)?.join(STATE_FILENAME))
}

fn load_or_init_state(app: &tauri::AppHandle) -> (BugReportState, Option<PathBuf>) {
    let path_opt = state_path(app).ok();
    let mut state = path_opt
        .as_ref()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<BugReportState>(&raw).ok())
        .unwrap_or_default();

    let mut dirty = false;
    if state.client_id.trim().len() < 16 {
        state.client_id = generate_client_id();
        dirty = true;
    }
    if dirty {
        if let Some(ref p) = path_opt {
            save_state_atomic(p, &state);
        }
    }
    (state, path_opt)
}

fn save_state_atomic(path: &PathBuf, state: &BugReportState) {
    let Ok(json) = serde_json::to_string_pretty(state) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if fs::write(&tmp, json.as_bytes()).is_ok() {
        if fs::rename(&tmp, path).is_err() {
            let _ = fs::write(path, json.as_bytes());
            let _ = fs::remove_file(&tmp);
        }
    } else {
        let _ = fs::write(path, json.as_bytes());
    }
}

pub fn serialize_bounded_payload(
    payload: &mut BugReportPayload,
    max_bytes: usize,
) -> Result<String, String> {
    let initial = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    if initial.len() <= max_bytes {
        return Ok(initial);
    }

    let suffix = "\n... [truncated]";
    let orig = payload.diagnostic.clone();
    let mut lo: usize = 0;
    let mut hi: usize = orig.len();
    let mut best: Option<String> = None;

    while lo <= hi {
        let mid = lo + (hi - lo) / 2;
        let mut end = mid;
        while end > 0 && !orig.is_char_boundary(end) {
            end -= 1;
        }
        payload.diagnostic = format!("{}{}", &orig[..end], suffix);
        let serialized = serde_json::to_string(payload).map_err(|e| e.to_string())?;
        if serialized.len() <= max_bytes {
            best = Some(serialized);
            if mid == orig.len() {
                break;
            }
            lo = mid + 1;
        } else {
            if mid == 0 {
                break;
            }
            hi = mid - 1;
        }
    }

    if let Some(ok_json) = best {
        return Ok(ok_json);
    }

    payload.diagnostic.clear();
    let stripped = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    if stripped.len() <= WORKER_HARD_LIMIT_BYTES {
        Ok(stripped)
    } else {
        Err("invalid_description".to_string())
    }
}

pub fn map_worker_error(status: u16, body: &str) -> &'static str {
    let extracted = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| {
            v.get("error")
                .or_else(|| v.get("code"))
                .and_then(|x| x.as_str())
                .map(|s| s.trim().to_ascii_lowercase())
        })
        .unwrap_or_default();

    let match_code = |code: &str| -> Option<&'static str> {
        match code {
            "rate_limited" | "too_many_requests" => Some("rate_limited"),
            "duplicate_report" | "duplicate" => Some("duplicate_report"),
            "reports_paused" | "paused" => Some("reports_paused"),
            "invalid_description" => Some("invalid_description"),
            "stale_timestamp" => Some("stale_timestamp"),
            "upstream_failed" => Some("upstream_failed"),
            _ => None,
        }
    };

    if let Some(mapped) = match_code(&extracted) {
        return mapped;
    }

    let low = body.to_ascii_lowercase();
    for needle in [
        "rate_limited",
        "duplicate_report",
        "reports_paused",
        "invalid_description",
        "stale_timestamp",
        "upstream_failed",
    ] {
        if low.contains(needle) {
            return needle;
        }
    }

    match status {
        429 => "rate_limited",
        409 => "duplicate_report",
        400 => "invalid_description",
        502 | 503 | 504 => "upstream_failed",
        _ => "upstream_failed",
    }
}

#[tauri::command]
pub async fn get_bug_report_status(app: tauri::AppHandle) -> Result<BugReportStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = io_lock().lock().unwrap_or_else(|p| p.into_inner());
        let (mut state, _) = load_or_init_state(&app);
        let now = current_epoch_secs();
        prune_state(&mut state, now);
        Ok(compute_status(&state, now))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_bug_report_preview(
    app: tauri::AppHandle,
    frontend: Option<FrontendDiagnosticsMeta>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || build_compact_report_for_app(&app, frontend))
        .await
        .map_err(|e| e.to_string())
}

fn format_error_chain(err: &(dyn std::error::Error + 'static)) -> String {
    let mut parts = vec![err.to_string()];
    let mut cur = err.source();
    while let Some(src) = cur {
        parts.push(src.to_string());
        cur = src.source();
    }
    parts.join(" -> ")
}

pub fn build_http_client() -> Result<reqwest::Client, String> {
    // Reuse ring already locked by tauri-plugin-updater (no aws-lc-rs C/C++ dep).
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .build()
        .map_err(|e| format_error_chain(&e))
}

#[tauri::command]
pub async fn submit_bug_report(
    app: tauri::AppHandle,
    category: String,
    description: String,
    include_diagnostic: bool,
    frontend: Option<FrontendDiagnosticsMeta>,
) -> Result<SubmitBugReportResult, String> {
    let now = current_epoch_secs();
    let (clean_cat, clean_desc) = match validate_report_input(&category, &description) {
        Ok(pair) => pair,
        Err(code) => {
            let status = {
                let _guard = io_lock().lock().unwrap_or_else(|p| p.into_inner());
                let (state, _) = load_or_init_state(&app);
                compute_status(&state, now)
            };
            return Ok(SubmitBugReportResult {
                ok: false,
                error_code: Some(code.to_string()),
                retry_after_secs: None,
                status,
            });
        }
    };

    let dedup_hash = compute_dedup_hash(&clean_cat, &clean_desc);
    let (client_id, initial_status) = {
        let _guard = io_lock().lock().unwrap_or_else(|p| p.into_inner());
        let (mut state, _) = load_or_init_state(&app);
        prune_state(&mut state, now);
        if let Err((code, retry_secs)) = check_local_limits(&state, now, &dedup_hash) {
            return Ok(SubmitBugReportResult {
                ok: false,
                error_code: Some(code.to_string()),
                retry_after_secs: (retry_secs > 0).then_some(retry_secs),
                status: compute_status(&state, now),
            });
        }
        (state.client_id.clone(), compute_status(&state, now))
    };

    let app_for_diag = app.clone();
    let cat_for_pow = clean_cat.clone();
    let version = env!("CARGO_PKG_VERSION").to_string();
    let ver_for_pow = version.clone();
    let (diagnostic, nonce, hash) = tauri::async_runtime::spawn_blocking(move || {
        let diag = if include_diagnostic {
            build_compact_report_for_app(&app_for_diag, frontend)
        } else {
            String::new()
        };
        let (nonce, hash) = solve_pow(now, &ver_for_pow, &cat_for_pow);
        (diag, nonce, hash)
    })
    .await
    .map_err(|e| e.to_string())?;

    let mut payload = BugReportPayload {
        app: "slate".to_string(),
        version,
        category: clean_cat.clone(),
        description: clean_desc,
        diagnostic,
        timestamp: now,
        nonce,
        hash,
        client_id,
    };

    let body_json = match serialize_bounded_payload(&mut payload, PAYLOAD_TARGET_MAX_BYTES) {
        Ok(j) => j,
        Err(code) => {
            return Ok(SubmitBugReportResult {
                ok: false,
                error_code: Some(code),
                retry_after_secs: None,
                status: initial_status,
            });
        }
    };

    let client = match build_http_client() {
        Ok(c) => c,
        Err(err) => {
            crate::diagnostics::record_error("ui", format!("Bug report HTTP client error: {err}"));
            return Ok(SubmitBugReportResult {
                ok: false,
                error_code: Some("network_error".to_string()),
                retry_after_secs: None,
                status: initial_status,
            });
        }
    };

    let send_res = client
        .post(WORKER_URL)
        .header("Content-Type", "application/json; charset=utf-8")
        .body(body_json)
        .send()
        .await;

    let resp = match send_res {
        Ok(r) => r,
        Err(err) => {
            let chain = format_error_chain(&err);
            crate::diagnostics::record_error(
                "ui",
                format!(
                    "Bug report network error (cat={clean_cat}, timeout={}, connect={}): {chain}",
                    err.is_timeout(),
                    err.is_connect()
                ),
            );
            return Ok(SubmitBugReportResult {
                ok: false,
                error_code: Some("network_error".to_string()),
                retry_after_secs: None,
                status: initial_status,
            });
        }
    };

    let status_code = resp.status().as_u16();
    let resp_body = resp.text().await.unwrap_or_default();

    if (200..300).contains(&status_code) {
        let updated_status = {
            let _guard = io_lock().lock().unwrap_or_else(|p| p.into_inner());
            let (mut state, path_opt) = load_or_init_state(&app);
            record_successful_send(&mut state, current_epoch_secs(), dedup_hash);
            if let Some(ref p) = path_opt {
                save_state_atomic(p, &state);
            }
            compute_status(&state, current_epoch_secs())
        };
        crate::diagnostics::record_info(
            "ui",
            format!("Bug report sent (cat={clean_cat}, diag={include_diagnostic})"),
        );
        crate::island::push_bug_report_sent_toast(&app);
        return Ok(SubmitBugReportResult {
            ok: true,
            error_code: None,
            retry_after_secs: None,
            status: updated_status,
        });
    }

    let mapped = map_worker_error(status_code, &resp_body);
    crate::diagnostics::record_warn(
        "ui",
        format!("Bug report rejected (http={status_code}, code={mapped}, cat={clean_cat})"),
    );
    Ok(SubmitBugReportResult {
        ok: false,
        error_code: Some(mapped.to_string()),
        retry_after_secs: None,
        status: initial_status,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pow_solver_produces_valid_four_zero_sha256_matching_formula() {
        let ts = 1_700_000_000_i64;
        let ver = "2.7.1";
        let cat = "mic_audio";
        let (nonce, hash) = solve_pow(ts, ver, cat);
        assert!(hash.starts_with("0000"), "expected 0000 prefix, got {hash}");
        assert_eq!(hash.len(), 64);
        assert_eq!(hash, hash.to_ascii_lowercase());
        let expected = sha256_hex(format!("slate:{ts}:{nonce}:{ver}:{cat}").as_bytes());
        assert_eq!(hash, expected);
    }

    #[test]
    fn validator_rejects_short_spam_and_whitespace_but_accepts_multilingual() {
        assert_eq!(validate_report_input("mic_audio", "ок"), Err("invalid_description"));
        assert_eq!(
            validate_report_input("ui", "аааааааааааааааа"),
            Err("invalid_description")
        );
        assert_eq!(
            validate_report_input("other", "   \t\n   "),
            Err("invalid_description")
        );
        assert_eq!(
            validate_report_input("games", "ab aaaaaaaaaa cd ef"),
            Err("invalid_description")
        );
        assert_eq!(
            validate_report_input("unknown", "Valid long description here"),
            Err("invalid_category")
        );

        assert!(validate_report_input(
            "mic_audio",
            "После смены гарнитуры кнопка мута перестала реагировать."
        )
        .is_ok());
        assert!(validate_report_input(
            "ui",
            "Після оновлення вікно налаштувань відкривається занадто повільно."
        )
        .is_ok());
        assert!(validate_report_input(
            "crash",
            "App closed unexpectedly right after clicking Save full log."
        )
        .is_ok());
    }

    #[test]
    fn bounded_json_truncates_long_cyrillic_diagnostic_under_limit() {
        let mut payload = BugReportPayload {
            app: "slate".to_string(),
            version: "2.7.1".to_string(),
            category: "mic_audio".to_string(),
            description: "Тестовое описание проблемы с микрофоном".to_string(),
            diagnostic: "Ошибка микрофона ".repeat(6_000),
            timestamp: 1_700_000_000,
            nonce: "1".to_string(),
            hash: "0000".to_string() + &"a".repeat(60),
            client_id: "a".repeat(32),
        };

        let json = serialize_bounded_payload(&mut payload, PAYLOAD_TARGET_MAX_BYTES).unwrap();
        assert!(json.len() <= PAYLOAD_TARGET_MAX_BYTES);
        assert!(json.len() < WORKER_HARD_LIMIT_BYTES);
        assert!(payload.diagnostic.ends_with("... [truncated]"));
    }

    #[test]
    fn antispam_enforces_cooldown_daily_limit_and_duplicate_window() {
        let mut state = BugReportState {
            client_id: "f".repeat(32),
            sent_timestamps: Vec::new(),
            recent_hashes: Vec::new(),
        };
        let t0 = 1_700_000_000_i64;
        let h1 = compute_dedup_hash("mic_audio", "First unique mic bug report");
        let h2 = compute_dedup_hash("ui", "Second unique ui bug report");
        let h3 = compute_dedup_hash("games", "Third unique games bug report");
        let h4 = compute_dedup_hash("other", "Fourth unique other bug report");

        assert!(check_local_limits(&state, t0, &h1).is_ok());
        record_successful_send(&mut state, t0, h1.clone());

        // Cooldown (10 min)
        let (code, wait) = check_local_limits(&state, t0 + 120, &h2).unwrap_err();
        assert_eq!(code, "rate_limited");
        assert_eq!(wait, 480);

        // Duplicate within 1 hour (even after cooldown)
        let (code_dup, _) = check_local_limits(&state, t0 + 601, &h1).unwrap_err();
        assert_eq!(code_dup, "duplicate_report");

        // Second & third allowed after cooldown
        assert!(check_local_limits(&state, t0 + 601, &h2).is_ok());
        record_successful_send(&mut state, t0 + 601, h2);
        assert!(check_local_limits(&state, t0 + 1_300, &h3).is_ok());
        record_successful_send(&mut state, t0 + 1_300, h3);

        // 4th report within 24h blocked
        let st = compute_status(&state, t0 + 2_000);
        assert!(!st.can_send);
        assert_eq!(st.remaining_today, 0);
        assert_eq!(st.limit_reason.as_deref(), Some("daily_limit"));
        assert!(check_local_limits(&state, t0 + 2_000, &h4).is_err());

        // Allowed after oldest ages out (> 24h)
        assert!(check_local_limits(&state, t0 + DAILY_WINDOW_SECS + 1, &h4).is_ok());
    }

    #[test]
    fn http_client_builds_with_ring_tls_provider() {
        let client = build_http_client();
        assert!(client.is_ok(), "HTTP client build failed: {:?}", client.err());
    }
}
