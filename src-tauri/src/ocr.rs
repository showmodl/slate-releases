//! Native Windows Screen OCR powered by `Windows.Media.Ocr` + WinRT `BitmapDecoder`.
//! Zero external crates and 0% idle CPU: the selection overlay is created lazily and hidden
//! immediately after capture, and `OcrEngine` lives only for a single `spawn_blocking` call.

use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize};

const OVERLAY_LABEL: &str = "ocr_overlay";
const FOCUS_GRACE_MS: u64 = 350;
const MIN_CAPTURE_DIM: i32 = 8;
const MAX_CAPTURE_DIM: i32 = 8192;
const UPSCALE_WIDTH_THRESHOLD: i32 = 700;
const UPSCALE_HEIGHT_THRESHOLD: i32 = 260;
const UPSCALE_MAX_DIM: i32 = 2800;
const OCR_BORDER_PAD: i32 = 16;
const DARK_BG_LUMA_THRESHOLD: u8 = 95;
const MAX_OCR_BASE64_BYTES: usize = 12 * 1024 * 1024;
pub const MAX_AR_CAPTURE_WIDTH: i32 = 1920;

static LAST_OVERLAY_SHOWN_MS: AtomicU64 = AtomicU64::new(0);
static OCR_OPENING: AtomicBool = AtomicBool::new(false);

struct OcrOpeningGuard;
impl Drop for OcrOpeningGuard {
    fn drop(&mut self) {
        OCR_OPENING.store(false, Ordering::SeqCst);
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OcrLanguageInfo {
    pub tag: String,
    pub display_name: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OcrResultPayload {
    pub text: String,
    pub language: String,
    pub lines_count: usize,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OcrPositionedLine {
    pub text: String,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct OcrOverlayBounds {
    pub origin_x: i32,
    pub origin_y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Default)]
pub struct OcrOverlayState(pub Mutex<OcrOverlayBounds>);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OcrOverlayOpenedPayload {
    languages: Vec<OcrLanguageInfo>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn norm_rect_to_physical(
    origin_x: i32,
    origin_y: i32,
    mon_w: i32,
    mon_h: i32,
    norm_x: f64,
    norm_y: f64,
    norm_w: f64,
    norm_h: f64,
) -> Result<(i32, i32, i32, i32), String> {
    if mon_w <= 0 || mon_h <= 0 {
        return Err("invalid_monitor_bounds".to_string());
    }
    if !(norm_x.is_finite() && norm_y.is_finite() && norm_w.is_finite() && norm_h.is_finite()) {
        return Err("invalid_selection".to_string());
    }
    let nx = norm_x.clamp(0.0, 1.0);
    let ny = norm_y.clamp(0.0, 1.0);
    let nw = norm_w.clamp(0.0, 1.0 - nx);
    let nh = norm_h.clamp(0.0, 1.0 - ny);

    let rx = (nx * mon_w as f64).round() as i32;
    let ry = (ny * mon_h as f64).round() as i32;
    let rw = (nw * mon_w as f64).round() as i32;
    let rh = (nh * mon_h as f64).round() as i32;

    let clamped_x = rx.clamp(0, mon_w - 1);
    let clamped_y = ry.clamp(0, mon_h - 1);
    let clamped_w = rw.min(mon_w - clamped_x);
    let clamped_h = rh.min(mon_h - clamped_y);
    if clamped_w < MIN_CAPTURE_DIM || clamped_h < MIN_CAPTURE_DIM {
        return Err("selection_too_small".to_string());
    }

    Ok((
        origin_x + clamped_x,
        origin_y + clamped_y,
        clamped_w,
        clamped_h,
    ))
}

pub fn compute_ocr_capture_dims(src_w: i32, src_h: i32) -> Result<(i32, i32, bool), String> {
    if src_w < MIN_CAPTURE_DIM
        || src_h < MIN_CAPTURE_DIM
        || src_w > MAX_CAPTURE_DIM
        || src_h > MAX_CAPTURE_DIM
    {
        return Err("invalid_capture_size".to_string());
    }
    let want_2x = (src_w < UPSCALE_WIDTH_THRESHOLD || src_h < UPSCALE_HEIGHT_THRESHOLD)
        && src_w * 2 <= UPSCALE_MAX_DIM
        && src_h * 2 <= UPSCALE_MAX_DIM;
    if want_2x {
        Ok((src_w * 2, src_h * 2, true))
    } else {
        Ok((src_w, src_h, false))
    }
}

pub fn select_auto_candidate_tags(available_tags: &[String]) -> Vec<String> {
    let mut picked: Vec<String> = Vec::with_capacity(3);
    let matches_prefix = |tag: &str, prefix: &str| {
        let lower = tag.trim().to_ascii_lowercase();
        lower == prefix
            || lower.starts_with(&format!("{prefix}-"))
            || lower.starts_with(&format!("{prefix}_"))
    };
    let already_picked = |list: &[String], candidate: &str| {
        list.iter()
            .any(|existing| existing.eq_ignore_ascii_case(candidate))
    };

    for prefix in ["ru", "uk", "en"] {
        if let Some(tag) = available_tags
            .iter()
            .map(|s| s.trim())
            .find(|t| !t.is_empty() && matches_prefix(t, prefix) && !already_picked(&picked, t))
        {
            picked.push(tag.to_string());
        }
    }

    for tag in available_tags.iter().map(|s| s.trim()) {
        if picked.len() >= 3 {
            break;
        }
        if !tag.is_empty() && !already_picked(&picked, tag) {
            picked.push(tag.to_string());
        }
    }

    picked
}

fn is_cyrillic_char(c: char) -> bool {
    ('\u{0400}'..='\u{04FF}').contains(&c) || ('\u{0500}'..='\u{052F}').contains(&c)
}

fn is_latin_char(c: char) -> bool {
    c.is_ascii_alphabetic() || ('\u{00C0}'..='\u{024F}').contains(&c)
}

fn is_valid_alnum_token(lower: &str) -> bool {
    matches!(
        lower,
        "v2" | "v3" | "4k" | "3d" | "2d" | "mp3" | "mp4" | "2x" | "3x" | "x64" | "x86" | "utf8"
    )
}

pub fn score_ocr_result(text: &str, lang_tag: &str) -> i32 {
    if text.trim().is_empty() {
        return -10_000;
    }

    let lang_lower = lang_tag.trim().to_ascii_lowercase();
    let is_ru = lang_lower == "ru" || lang_lower.starts_with("ru-") || lang_lower.starts_with("ru_");
    let is_uk = lang_lower == "uk" || lang_lower.starts_with("uk-") || lang_lower.starts_with("uk_");
    let is_en = lang_lower == "en" || lang_lower.starts_with("en-") || lang_lower.starts_with("en_");

    let mut score: i32 = 0;

    for token in text.split(|c: char| !c.is_alphanumeric()) {
        if token.is_empty() {
            continue;
        }

        let mut has_cyr = false;
        let mut has_lat = false;
        let mut has_digit = false;
        let mut lower_to_upper: i32 = 0;
        let mut prev_alpha_lower = false;
        let mut letters: Vec<char> = Vec::new();
        let lower = token.to_lowercase();

        for c in token.chars() {
            if c.is_ascii_digit() {
                has_digit = true;
                prev_alpha_lower = false;
            } else if c.is_alphabetic() {
                if is_cyrillic_char(c) {
                    has_cyr = true;
                } else if is_latin_char(c) {
                    has_lat = true;
                }
                if prev_alpha_lower && c.is_uppercase() {
                    lower_to_upper += 1;
                }
                prev_alpha_lower = c.is_lowercase();
                letters.push(c);
            } else {
                prev_alpha_lower = false;
            }
        }

        if lower_to_upper > 0 {
            score -= lower_to_upper * 18;
        }
        if has_cyr && has_lat {
            score -= 25;
        }

        let bad_digit_glue = has_digit && !letters.is_empty() && !is_valid_alnum_token(&lower);
        if bad_digit_glue {
            score -= 12;
        }

        let normal_case = !letters.is_empty()
            && (letters.iter().all(|c| c.is_lowercase())
                || letters.iter().all(|c| c.is_uppercase())
                || (letters[0].is_uppercase() && letters[1..].iter().all(|c| c.is_lowercase())));

        let is_clean = letters.len() >= 2
            && !(has_cyr && has_lat)
            && lower_to_upper == 0
            && normal_case
            && !bad_digit_glue;

        if is_clean {
            score += 10 + letters.len().min(8) as i32;
            if has_cyr && !has_lat && (is_ru || is_uk) {
                score += 14;
            } else if has_lat && !has_cyr && is_en {
                score += 2;
            }
        }

        for c in lower.chars() {
            if matches!(c, 'є' | 'ї' | 'і' | 'ґ') {
                if is_uk {
                    score += 8;
                } else if is_ru {
                    score -= 4;
                }
            } else if matches!(c, 'ы' | 'ъ' | 'э' | 'ё') {
                if is_ru {
                    score += 8;
                } else if is_uk {
                    score -= 4;
                }
            }
        }
    }

    score
}

fn average_border_bgra(bgra: &[u8], w: i32, h: i32) -> [u8; 4] {
    let wu = w as usize;
    let hu = h as usize;
    if wu == 0 || hu == 0 || bgra.len() < wu * hu * 4 {
        return [0, 0, 0, 255];
    }

    let mut sum_b: u64 = 0;
    let mut sum_g: u64 = 0;
    let mut sum_r: u64 = 0;
    let mut count: u64 = 0;

    let mut add_px = |x: usize, y: usize| {
        let idx = (y * wu + x) * 4;
        sum_b += bgra[idx] as u64;
        sum_g += bgra[idx + 1] as u64;
        sum_r += bgra[idx + 2] as u64;
        count += 1;
    };

    for x in 0..wu {
        add_px(x, 0);
        if hu > 1 {
            add_px(x, hu - 1);
        }
    }
    if hu > 2 {
        for y in 1..(hu - 1) {
            add_px(0, y);
            if wu > 1 {
                add_px(wu - 1, y);
            }
        }
    }

    if count == 0 {
        return [0, 0, 0, 255];
    }
    [
        (sum_b / count) as u8,
        (sum_g / count) as u8,
        (sum_r / count) as u8,
        255,
    ]
}

pub fn estimate_bg_luma(bgra: &[u8], w: i32, h: i32) -> u8 {
    let [b, g, r, _] = average_border_bgra(bgra, w, h);
    ((299u32 * r as u32 + 587u32 * g as u32 + 114u32 * b as u32) / 1000) as u8
}

pub fn pad_bgra_border(
    bgra: &[u8],
    w: i32,
    h: i32,
    pad: i32,
) -> Result<(Vec<u8>, i32, i32), String> {
    if w <= 0 || h <= 0 || pad < 0 {
        return Err("invalid_pad_dimensions".to_string());
    }
    let wu = w as usize;
    let hu = h as usize;
    let expected = wu
        .checked_mul(hu)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "pad_overflow".to_string())?;
    if bgra.len() != expected {
        return Err("invalid_bgra_length".to_string());
    }

    let pad_total = pad
        .checked_mul(2)
        .ok_or_else(|| "pad_overflow".to_string())?;
    let out_w = w
        .checked_add(pad_total)
        .ok_or_else(|| "pad_overflow".to_string())?;
    let out_h = h
        .checked_add(pad_total)
        .ok_or_else(|| "pad_overflow".to_string())?;
    let out_wu = out_w as usize;
    let out_hu = out_h as usize;
    let out_len = out_wu
        .checked_mul(out_hu)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "pad_overflow".to_string())?;

    let fill = average_border_bgra(bgra, w, h);
    let mut out = Vec::with_capacity(out_len);
    for _ in 0..(out_wu * out_hu) {
        out.extend_from_slice(&fill);
    }

    let pad_u = pad as usize;
    let src_row_bytes = wu * 4;
    let dst_row_bytes = out_wu * 4;
    for row in 0..hu {
        let src_start = row * src_row_bytes;
        let dst_start = (row + pad_u) * dst_row_bytes + pad_u * 4;
        out[dst_start..dst_start + src_row_bytes]
            .copy_from_slice(&bgra[src_start..src_start + src_row_bytes]);
    }

    Ok((out, out_w, out_h))
}

/// Computes target capture resolution for full-monitor AR OCR (downscaling >1920px monitors
/// proportionally with rounded aspect ratio so 2K/4K/ultrawide screens map back without drift).
pub fn compute_ar_capture_dims(orig_w: i32, orig_h: i32) -> Result<(i32, i32), String> {
    if orig_w <= 0 || orig_h <= 0 {
        return Err("invalid_capture_size".to_string());
    }
    if orig_w <= MAX_AR_CAPTURE_WIDTH {
        return Ok((orig_w, orig_h));
    }
    let dst_w = MAX_AR_CAPTURE_WIDTH;
    let dst_h = (((orig_h as i64) * (dst_w as i64) + (orig_w as i64 / 2)) / (orig_w as i64))
        .max(1) as i32;
    Ok((dst_w, dst_h))
}

/// Maps a WinRT `OcrWord` bounding rectangle from the padded downscaled capture bitmap back into
/// monitor-local physical pixels `[0..orig_w, 0..orig_h]` using `f64` precision (zero edge drift
/// on `2560×1440` / `3840×2160` at 100%, 125%, 150%, or 200% Windows DPI).
pub fn map_padded_ocr_box_to_monitor(
    min_x: f32,
    min_y: f32,
    max_x: f32,
    max_y: f32,
    pad: i32,
    cap_w: i32,
    cap_h: i32,
    orig_w: i32,
    orig_h: i32,
) -> Option<(i32, i32, i32, i32)> {
    if orig_w <= 0 || orig_h <= 0 || cap_w <= 0 || cap_h <= 0 {
        return None;
    }
    if !(min_x.is_finite() && min_y.is_finite() && max_x.is_finite() && max_y.is_finite())
        || min_x >= max_x
        || min_y >= max_y
    {
        return None;
    }
    let scale_x = (orig_w as f64) / (cap_w as f64);
    let scale_y = (orig_h as f64) / (cap_h as f64);
    let pad_f = pad as f64;

    let rx = ((min_x as f64 - pad_f) * scale_x).round() as i32;
    let ry = ((min_y as f64 - pad_f) * scale_y).round() as i32;
    let rx2 = ((max_x as f64 - pad_f) * scale_x).round() as i32;
    let ry2 = ((max_y as f64 - pad_f) * scale_y).round() as i32;

    let clamped_x = rx.clamp(0, (orig_w - 1).max(0));
    let clamped_y = ry.clamp(0, (orig_h - 1).max(0));
    let clamped_w = (rx2 - clamped_x).clamp(4, (orig_w - clamped_x).max(4));
    let clamped_h = (ry2 - clamped_y).clamp(4, (orig_h - clamped_y).max(4));
    Some((clamped_x, clamped_y, clamped_w, clamped_h))
}

pub fn invert_bgra_rgb(bgra: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bgra.len());
    for chunk in bgra.chunks_exact(4) {
        out.push(255 - chunk[0]);
        out.push(255 - chunk[1]);
        out.push(255 - chunk[2]);
        out.push(255);
    }
    out
}

pub fn assemble_ocr_lines(raw_lines: &[String]) -> (String, usize) {
    let lines: Vec<&str> = raw_lines
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let count = lines.len();
    (lines.join("\n"), count)
}

const URL_ALLOWED_TLDS: &[&str] = &[
    "com", "org", "net", "io", "dev", "ai", "gg", "me", "ua", "ru", "uk", "de", "pl", "co", "tv",
    "app", "xyz", "info", "edu", "gov", "be", "ly", "to", "sh", "cc", "pro", "site", "online",
    "store", "tech", "cloud", "news", "live", "wiki",
];

fn normalize_ocr_protocol_spaces(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;

    while i < bytes.len() {
        let prev_is_alnum = i > 0 && bytes[i - 1].is_ascii_alphanumeric();
        if !prev_is_alnum {
            let matched_scheme = if i + 5 <= bytes.len()
                && bytes[i..i + 5].eq_ignore_ascii_case(b"https")
            {
                Some(("https://", 5usize))
            } else if i + 4 <= bytes.len() && bytes[i..i + 4].eq_ignore_ascii_case(b"http") {
                Some(("http://", 4usize))
            } else {
                None
            };

            if let Some((canonical, scheme_len)) = matched_scheme {
                let mut j = i + scheme_len;
                while j < bytes.len() && bytes[j] == b' ' {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b':' {
                    j += 1;
                    while j < bytes.len() && bytes[j] == b' ' {
                        j += 1;
                    }
                    if j + 2 <= bytes.len() && bytes[j] == b'/' && bytes[j + 1] == b'/' {
                        j += 2;
                        while j < bytes.len() && bytes[j] == b' ' {
                            j += 1;
                        }
                        out.push_str(canonical);
                        i = j;
                        continue;
                    }
                }
            }
        }

        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn trim_url_edge_punctuation(raw: &str) -> String {
    let mut s = raw
        .trim_start_matches(|c: char| matches!(c, '(' | '[' | '{' | '<' | '"' | '\'' | '«'))
        .to_string();

    while let Some(last) = s.chars().last() {
        if matches!(
            last,
            '.' | ',' | ';' | ':' | '!' | '?' | ']' | '}' | '>' | '"' | '\'' | '»'
        ) {
            s.pop();
            continue;
        }
        if last == ')' {
            let opens = s.chars().filter(|&c| c == '(').count();
            let closes = s.chars().filter(|&c| c == ')').count();
            if closes > opens {
                s.pop();
                continue;
            }
        }
        break;
    }
    s
}

fn is_valid_bare_domain_token(clean: &str) -> bool {
    let host_port = clean.split(['/', '?', '#']).next().unwrap_or("");
    if host_port.is_empty() {
        return false;
    }
    let host = if let Some((h, port)) = host_port.split_once(':') {
        if port.is_empty()
            || !port.bytes().all(|b| b.is_ascii_digit())
            || port.parse::<u16>().ok().is_none_or(|p| p == 0)
        {
            return false;
        }
        h
    } else {
        host_port
    };

    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    let tld = labels.last().copied().unwrap_or("").to_ascii_lowercase();
    if !URL_ALLOWED_TLDS.contains(&tld.as_str()) {
        return false;
    }

    for label in &labels {
        if label.is_empty() {
            return false;
        }
        let bytes = label.as_bytes();
        if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
            return false;
        }
        if !bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return false;
        }
        if bytes.iter().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    true
}

pub fn extract_first_url(text: &str) -> Option<String> {
    let normalized = normalize_ocr_protocol_spaces(text);

    // Priority 1: full http:// or https:// URL.
    let bytes = normalized.as_bytes();
    let mut i = 0usize;
    while i + 7 <= bytes.len() {
        let is_https = i + 8 <= bytes.len() && bytes[i..i + 8].eq_ignore_ascii_case(b"https://");
        let is_http = !is_https && bytes[i..i + 7].eq_ignore_ascii_case(b"http://");
        if is_https || is_http {
            let prefix_len = if is_https { 8 } else { 7 };
            let rest = &normalized[i + prefix_len..];
            let end_rel = rest
                .find(|c: char| {
                    c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '<' | '>')
                })
                .unwrap_or(rest.len());
            let raw = trim_url_edge_punctuation(&rest[..end_rel]);
            let scheme = if is_https { "https://" } else { "http://" };
            let candidate = format!("{scheme}{raw}");
            if let Ok(parsed) = tauri::Url::parse(&candidate) {
                if let Some(host) = parsed.host_str() {
                    if !host.is_empty()
                        && (host.contains('.') || host.eq_ignore_ascii_case("localhost"))
                    {
                        return Some(candidate);
                    }
                }
            }
            i += prefix_len + end_rel;
            continue;
        }
        i += 1;
    }

    // Priority 2: www.* URLs.
    for token in normalized.split_whitespace() {
        if token.contains('@') || token.contains('\\') {
            continue;
        }
        let clean = trim_url_edge_punctuation(token);
        if clean.len() >= 5 && clean[..4].eq_ignore_ascii_case("www.") {
            let candidate = format!("https://{clean}");
            if let Ok(parsed) = tauri::Url::parse(&candidate) {
                if parsed.host_str().is_some_and(|h| h.contains('.')) {
                    return Some(candidate);
                }
            }
        }
    }

    // Priority 3: bare domain with allowlisted TLD (excludes emails, paths, versions).
    for token in normalized.split_whitespace() {
        if token.contains('@') || token.contains('\\') || token.contains("://") {
            continue;
        }
        let clean = trim_url_edge_punctuation(token);
        if !is_valid_bare_domain_token(&clean) {
            continue;
        }
        let candidate = format!("https://{clean}");
        if let Ok(parsed) = tauri::Url::parse(&candidate) {
            if parsed.host_str().is_some_and(|h| h.contains('.')) {
                return Some(candidate);
            }
        }
    }

    None
}

#[cfg(windows)]
mod win_ocr {
    use super::{
        assemble_ocr_lines, compute_ar_capture_dims, compute_ocr_capture_dims, estimate_bg_luma,
        invert_bgra_rgb, map_padded_ocr_box_to_monitor, pad_bgra_border, score_ocr_result,
        select_auto_candidate_tags, DARK_BG_LUMA_THRESHOLD, OCR_BORDER_PAD, OcrLanguageInfo,
        OcrOverlayBounds, OcrPositionedLine, OcrResultPayload,
    };
    use std::ffi::c_void;
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{
        BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat, SoftwareBitmap,
    };
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};
    use windows::Win32::Foundation::{HWND, POINT, RPC_E_CHANGED_MODE, S_FALSE, S_OK};
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, CreateDIBSection, DeleteDC,
        DeleteObject, GdiFlush, GetDC, GetMonitorInfoW, MonitorFromPoint, ReleaseDC, SelectObject,
        SetBrushOrgEx, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DIB_RGB_COLORS, HALFTONE, HDC, HGDIOBJ, MONITORINFO, MONITOR_DEFAULTTONEAREST, SRCCOPY,
    };
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    struct ComGuard(bool);
    impl ComGuard {
        fn init() -> Result<Self, String> {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if hr == S_OK || hr == S_FALSE {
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

    struct ScreenDcGuard(HDC);
    impl Drop for ScreenDcGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = ReleaseDC(HWND::default(), self.0);
            }
        }
    }

    struct MemDcGuard(HDC);
    impl Drop for MemDcGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = DeleteDC(self.0);
            }
        }
    }

    struct SelectedObjGuard {
        hdc: HDC,
        prev: HGDIOBJ,
        owned: HGDIOBJ,
    }
    impl Drop for SelectedObjGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = SelectObject(self.hdc, self.prev);
                let _ = DeleteObject(self.owned);
            }
        }
    }

    pub fn get_cursor_monitor_bounds() -> Result<OcrOverlayBounds, String> {
        unsafe {
            let mut pt = POINT::default();
            let _ = GetCursorPos(&mut pt);
            let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if !GetMonitorInfoW(hmon, &mut info).as_bool() {
                return Err("monitor_info_failed".to_string());
            }
            let r = info.rcMonitor;
            Ok(OcrOverlayBounds {
                origin_x: r.left,
                origin_y: r.top,
                width: (r.right - r.left).max(1),
                height: (r.bottom - r.top).max(1),
            })
        }
    }

    pub fn list_installed_ocr_languages() -> Result<Vec<OcrLanguageInfo>, String> {
        let _com = ComGuard::init()?;
        let langs = OcrEngine::AvailableRecognizerLanguages()
            .map_err(|e| format!("Failed to query OCR languages: {e}"))?;
        let count = langs.Size().map_err(|e| e.to_string())?;
        let mut out = Vec::with_capacity(count as usize);
        for i in 0..count {
            if let Ok(lang) = langs.GetAt(i) {
                let tag = lang.LanguageTag().map(|s| s.to_string()).unwrap_or_default();
                let display_name = lang
                    .DisplayName()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|_| tag.clone());
                if !tag.is_empty() {
                    out.push(OcrLanguageInfo { tag, display_name });
                }
            }
        }
        Ok(out)
    }

    fn resolve_ocr_engines(lang_tag: Option<&str>) -> Result<Vec<(OcrEngine, String)>, String> {
        let clean = lang_tag.map(|s| s.trim()).filter(|s| !s.is_empty());
        if let Some(tag) = clean {
            if !tag.eq_ignore_ascii_case("auto") {
                if let Ok(lang) = Language::CreateLanguage(&HSTRING::from(tag)) {
                    if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                        let used = engine
                            .RecognizerLanguage()
                            .and_then(|l| l.LanguageTag())
                            .map(|s| s.to_string())
                            .unwrap_or_else(|_| tag.to_string());
                        return Ok(vec![(engine, used)]);
                    }
                }
            }
        }

        let mut engines: Vec<(OcrEngine, String)> = Vec::new();
        if let Ok(langs) = OcrEngine::AvailableRecognizerLanguages() {
            if let Ok(count) = langs.Size() {
                let mut available_tags = Vec::with_capacity(count as usize);
                for i in 0..count {
                    if let Ok(lang) = langs.GetAt(i) {
                        if let Ok(tag) = lang.LanguageTag() {
                            let s = tag.to_string();
                            if !s.is_empty() {
                                available_tags.push(s);
                            }
                        }
                    }
                }
                for candidate in select_auto_candidate_tags(&available_tags) {
                    if let Ok(lang) = Language::CreateLanguage(&HSTRING::from(candidate.as_str())) {
                        if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                            let used = engine
                                .RecognizerLanguage()
                                .and_then(|l| l.LanguageTag())
                                .map(|s| s.to_string())
                                .unwrap_or(candidate);
                            if !engines
                                .iter()
                                .any(|(_, existing)| existing.eq_ignore_ascii_case(&used))
                            {
                                engines.push((engine, used));
                            }
                        }
                    }
                }
            }
        }

        if !engines.is_empty() {
            return Ok(engines);
        }

        if let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() {
            let used = engine
                .RecognizerLanguage()
                .and_then(|l| l.LanguageTag())
                .map(|s| s.to_string())
                .unwrap_or_else(|_| "auto".to_string());
            return Ok(vec![(engine, used)]);
        }

        Err("no_ocr_language_installed".to_string())
    }

    fn recognize_with_engine(
        engine: &OcrEngine,
        target_bmp: &SoftwareBitmap,
        used_lang: &str,
    ) -> Result<OcrResultPayload, String> {
        let result = engine
            .RecognizeAsync(target_bmp)
            .map_err(|e| format!("RecognizeAsync failed: {e}"))?
            .get()
            .map_err(|e| format!("OCR recognition failed: {e}"))?;

        let lines_vec = result.Lines().map_err(|e| e.to_string())?;
        let count = lines_vec.Size().map_err(|e| e.to_string())?;
        let mut raw_lines = Vec::with_capacity(count as usize);
        for i in 0..count {
            if let Ok(line) = lines_vec.GetAt(i) {
                if let Ok(txt) = line.Text() {
                    raw_lines.push(txt.to_string());
                }
            }
        }

        let (text, lines_count) = assemble_ocr_lines(&raw_lines);
        Ok(OcrResultPayload {
            text,
            language: used_lang.to_string(),
            lines_count,
        })
    }

    fn recognize_software_bitmap(
        raw_bmp: &SoftwareBitmap,
        lang_tag: Option<&str>,
    ) -> Result<OcrResultPayload, String> {
        let engines = resolve_ocr_engines(lang_tag)?;
        let fmt = raw_bmp
            .BitmapPixelFormat()
            .map_err(|e| format!("BitmapPixelFormat failed: {e}"))?;
        let alpha = raw_bmp
            .BitmapAlphaMode()
            .unwrap_or(BitmapAlphaMode::Premultiplied);

        let owned_converted = if fmt != BitmapPixelFormat::Bgra8 || alpha == BitmapAlphaMode::Straight
        {
            Some(
                SoftwareBitmap::ConvertWithAlpha(
                    raw_bmp,
                    BitmapPixelFormat::Bgra8,
                    BitmapAlphaMode::Premultiplied,
                )
                .map_err(|e| format!("Bitmap conversion failed: {e}"))?,
            )
        } else {
            None
        };
        let target_bmp = owned_converted.as_ref().unwrap_or(raw_bmp);

        let mut best: Option<(i32, OcrResultPayload)> = None;
        let mut last_err: Option<String> = None;

        for (engine, used_lang) in engines {
            match recognize_with_engine(&engine, target_bmp, &used_lang) {
                Ok(payload) => {
                    let sc = score_ocr_result(&payload.text, &payload.language);
                    if best.as_ref().is_none_or(|(best_sc, _)| sc > *best_sc) {
                        best = Some((sc, payload));
                    }
                }
                Err(e) => {
                    last_err = Some(e);
                }
            }
        }

        best.map(|(_, payload)| payload)
            .ok_or_else(|| last_err.unwrap_or_else(|| "OCR recognition failed".to_string()))
    }

    fn software_bitmap_from_bgra(
        pixels: &[u8],
        width: i32,
        height: i32,
    ) -> Result<SoftwareBitmap, String> {
        let writer = DataWriter::new().map_err(|e| format!("DataWriter::new failed: {e}"))?;
        writer
            .WriteBytes(pixels)
            .map_err(|e| format!("WriteBytes failed: {e}"))?;
        let buffer = writer
            .DetachBuffer()
            .map_err(|e| format!("DetachBuffer failed: {e}"))?;
        SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
            &buffer,
            BitmapPixelFormat::Bgra8,
            width,
            height,
            BitmapAlphaMode::Ignore,
        )
        .map_err(|e| format!("SoftwareBitmap creation failed: {e}"))
    }

    pub fn capture_screen_rect_bgra_1to1(
        x: i32,
        y: i32,
        w: i32,
        h: i32,
    ) -> Result<Vec<u8>, String> {
        if w <= 0 || h <= 0 {
            return Err("invalid_capture_size".to_string());
        }
        let byte_len = (w as usize)
            .checked_mul(h as usize)
            .and_then(|px| px.checked_mul(4))
            .ok_or_else(|| "capture_overflow".to_string())?;

        let dst_bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // top-down BGRA32
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: byte_len as u32,
                ..Default::default()
            },
            bmiColors: [Default::default()],
        };

        unsafe {
            let screen_dc = GetDC(HWND::default());
            if screen_dc.is_invalid() {
                return Err("GetDC failed".to_string());
            }
            let _screen_guard = ScreenDcGuard(screen_dc);

            let dst_dc = CreateCompatibleDC(screen_dc);
            if dst_dc.is_invalid() {
                return Err("CreateCompatibleDC failed".to_string());
            }
            let _dst_dc_guard = MemDcGuard(dst_dc);

            let mut bits_ptr: *mut c_void = std::ptr::null_mut();
            let dst_bmp = CreateDIBSection(dst_dc, &dst_bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0)
                .map_err(|e| format!("CreateDIBSection failed: {e}"))?;
            if bits_ptr.is_null() {
                let _ = DeleteObject(HGDIOBJ(dst_bmp.0));
                return Err("CreateDIBSection null buffer".to_string());
            }
            let prev_dst = SelectObject(dst_dc, HGDIOBJ(dst_bmp.0));
            let _dst_bmp_guard = SelectedObjGuard {
                hdc: dst_dc,
                prev: prev_dst,
                owned: HGDIOBJ(dst_bmp.0),
            };

            BitBlt(dst_dc, 0, 0, w, h, screen_dc, x, y, SRCCOPY)
                .map_err(|e| format!("BitBlt failed: {e}"))?;

            let _ = GdiFlush();
            let mut pixels = std::slice::from_raw_parts(bits_ptr as *const u8, byte_len).to_vec();
            for chunk in pixels.chunks_exact_mut(4) {
                chunk[3] = 0xFF;
            }
            Ok(pixels)
        }
    }

    pub fn capture_screen_region_bgra(
        x: i32,
        y: i32,
        w: i32,
        h: i32,
    ) -> Result<(Vec<u8>, i32, i32), String> {
        if w <= 0 || h <= 0 {
            return Err("invalid_capture_size".to_string());
        }
        let (dst_w, dst_h, upscale) = compute_ocr_capture_dims(w, h)?;
        if dst_w <= 0 || dst_h <= 0 {
            return Err("invalid_capture_size".to_string());
        }
        if !upscale && dst_w == w && dst_h == h {
            let pixels = capture_screen_rect_bgra_1to1(x, y, w, h)?;
            return Ok((pixels, w, h));
        }
        let byte_len = (dst_w as usize)
            .checked_mul(dst_h as usize)
            .and_then(|px| px.checked_mul(4))
            .ok_or_else(|| "capture_overflow".to_string())?;

        let dst_bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: dst_w,
                biHeight: -dst_h, // top-down BGRA32
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: byte_len as u32,
                ..Default::default()
            },
            bmiColors: [Default::default()],
        };

        unsafe {
            let screen_dc = GetDC(HWND::default());
            if screen_dc.is_invalid() {
                return Err("GetDC failed".to_string());
            }
            let _screen_guard = ScreenDcGuard(screen_dc);

            let dst_dc = CreateCompatibleDC(screen_dc);
            if dst_dc.is_invalid() {
                return Err("CreateCompatibleDC failed".to_string());
            }
            let _dst_dc_guard = MemDcGuard(dst_dc);

            let mut bits_ptr: *mut c_void = std::ptr::null_mut();
            let dst_bmp = CreateDIBSection(dst_dc, &dst_bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0)
                .map_err(|e| format!("CreateDIBSection failed: {e}"))?;
            if bits_ptr.is_null() {
                let _ = DeleteObject(HGDIOBJ(dst_bmp.0));
                return Err("CreateDIBSection null buffer".to_string());
            }
            let prev_dst = SelectObject(dst_dc, HGDIOBJ(dst_bmp.0));
            let _dst_bmp_guard = SelectedObjGuard {
                hdc: dst_dc,
                prev: prev_dst,
                owned: HGDIOBJ(dst_bmp.0),
            };

            let tmp_dc = CreateCompatibleDC(screen_dc);
            if tmp_dc.is_invalid() {
                return Err("CreateCompatibleDC (tmp) failed".to_string());
            }
            let _tmp_dc_guard = MemDcGuard(tmp_dc);
            let tmp_bmp = CreateCompatibleBitmap(screen_dc, w, h);
            if tmp_bmp.is_invalid() {
                return Err("CreateCompatibleBitmap failed".to_string());
            }
            let prev_tmp = SelectObject(tmp_dc, HGDIOBJ(tmp_bmp.0));
            let _tmp_bmp_guard = SelectedObjGuard {
                hdc: tmp_dc,
                prev: prev_tmp,
                owned: HGDIOBJ(tmp_bmp.0),
            };
            BitBlt(tmp_dc, 0, 0, w, h, screen_dc, x, y, SRCCOPY)
                .map_err(|e| format!("BitBlt failed: {e}"))?;
            let _ = SetStretchBltMode(dst_dc, HALFTONE);
            let _ = SetBrushOrgEx(dst_dc, 0, 0, None);
            if !StretchBlt(dst_dc, 0, 0, dst_w, dst_h, tmp_dc, 0, 0, w, h, SRCCOPY).as_bool() {
                return Err("StretchBlt failed".to_string());
            }

            let _ = GdiFlush();
            let mut pixels = std::slice::from_raw_parts(bits_ptr as *const u8, byte_len).to_vec();
            for chunk in pixels.chunks_exact_mut(4) {
                chunk[3] = 0xFF;
            }
            Ok((pixels, dst_w, dst_h))
        }
    }

    pub fn recognize_screen_region(
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        lang_tag: Option<&str>,
    ) -> Result<OcrResultPayload, String> {
        let _com = ComGuard::init()?;
        let (pixels, dst_w, dst_h) = capture_screen_region_bgra(x, y, w, h)?;
        let bg_luma = estimate_bg_luma(&pixels, dst_w, dst_h);
        let (padded, pad_w, pad_h) = pad_bgra_border(&pixels, dst_w, dst_h, OCR_BORDER_PAD)?;
        let bitmap = software_bitmap_from_bgra(&padded, pad_w, pad_h)?;
        let mut best = recognize_software_bitmap(&bitmap, lang_tag)?;

        if bg_luma < DARK_BG_LUMA_THRESHOLD {
            let inverted = invert_bgra_rgb(&padded);
            if let Ok(inv_bmp) = software_bitmap_from_bgra(&inverted, pad_w, pad_h) {
                if let Ok(inv_res) = recognize_software_bitmap(&inv_bmp, lang_tag) {
                    if !inv_res.text.is_empty()
                        && (best.text.is_empty()
                            || score_ocr_result(&inv_res.text, &inv_res.language)
                                > score_ocr_result(&best.text, &best.language))
                    {
                        best = inv_res;
                    }
                }
            }
        }

        Ok(best)
    }

    pub fn recognize_encoded_image_bytes(
        bytes: &[u8],
        lang_tag: Option<&str>,
    ) -> Result<OcrResultPayload, String> {
        if bytes.is_empty() {
            return Err("empty_image".to_string());
        }
        let _com = ComGuard::init()?;
        let stream = InMemoryRandomAccessStream::new()
            .map_err(|e| format!("InMemoryRandomAccessStream failed: {e}"))?;
        let out_stream = stream
            .GetOutputStreamAt(0)
            .map_err(|e| format!("GetOutputStreamAt failed: {e}"))?;
        let writer = DataWriter::CreateDataWriter(&out_stream)
            .map_err(|e| format!("CreateDataWriter failed: {e}"))?;
        writer
            .WriteBytes(bytes)
            .map_err(|e| format!("WriteBytes failed: {e}"))?;
        writer
            .StoreAsync()
            .map_err(|e| format!("StoreAsync failed: {e}"))?
            .get()
            .map_err(|e| format!("StoreAsync wait failed: {e}"))?;
        writer
            .FlushAsync()
            .map_err(|e| format!("FlushAsync failed: {e}"))?
            .get()
            .map_err(|e| format!("FlushAsync wait failed: {e}"))?;
        let _ = writer.DetachStream();

        stream.Seek(0).map_err(|e| format!("Seek failed: {e}"))?;
        let decoder = BitmapDecoder::CreateAsync(&stream)
            .map_err(|e| format!("BitmapDecoder failed: {e}"))?
            .get()
            .map_err(|e| format!("BitmapDecoder wait failed: {e}"))?;
        let bitmap = decoder
            .GetSoftwareBitmapAsync()
            .map_err(|e| format!("GetSoftwareBitmapAsync failed: {e}"))?
            .get()
            .map_err(|e| format!("GetSoftwareBitmapAsync wait failed: {e}"))?;
        recognize_software_bitmap(&bitmap, lang_tag)
    }

    pub fn capture_monitor_for_ar_ocr(
        x: i32,
        y: i32,
        w: i32,
        h: i32,
    ) -> Result<(Vec<u8>, i32, i32), String> {
        let (dst_w, dst_h) = compute_ar_capture_dims(w, h)?;
        if dst_w == w && dst_h == h {
            let px = capture_screen_rect_bgra_1to1(x, y, w, h)?;
            return Ok((px, w, h));
        }
        let byte_len = (dst_w as usize)
            .checked_mul(dst_h as usize)
            .and_then(|px| px.checked_mul(4))
            .ok_or_else(|| "capture_overflow".to_string())?;

        let dst_bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: dst_w,
                biHeight: -dst_h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: byte_len as u32,
                ..Default::default()
            },
            bmiColors: [Default::default()],
        };

        unsafe {
            let screen_dc = GetDC(HWND::default());
            if screen_dc.is_invalid() {
                return Err("GetDC failed".to_string());
            }
            let _screen_guard = ScreenDcGuard(screen_dc);

            let dst_dc = CreateCompatibleDC(screen_dc);
            if dst_dc.is_invalid() {
                return Err("CreateCompatibleDC failed".to_string());
            }
            let _dst_dc_guard = MemDcGuard(dst_dc);

            let mut bits_ptr: *mut c_void = std::ptr::null_mut();
            let dst_bmp =
                CreateDIBSection(dst_dc, &dst_bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0)
                    .map_err(|e| format!("CreateDIBSection failed: {e}"))?;
            if bits_ptr.is_null() {
                let _ = DeleteObject(HGDIOBJ(dst_bmp.0));
                return Err("CreateDIBSection null buffer".to_string());
            }
            let prev_dst = SelectObject(dst_dc, HGDIOBJ(dst_bmp.0));
            let _dst_bmp_guard = SelectedObjGuard {
                hdc: dst_dc,
                prev: prev_dst,
                owned: HGDIOBJ(dst_bmp.0),
            };

            let tmp_dc = CreateCompatibleDC(screen_dc);
            if tmp_dc.is_invalid() {
                return Err("CreateCompatibleDC (tmp) failed".to_string());
            }
            let _tmp_dc_guard = MemDcGuard(tmp_dc);
            let tmp_bmp = CreateCompatibleBitmap(screen_dc, w, h);
            if tmp_bmp.is_invalid() {
                return Err("CreateCompatibleBitmap failed".to_string());
            }
            let prev_tmp = SelectObject(tmp_dc, HGDIOBJ(tmp_bmp.0));
            let _tmp_bmp_guard = SelectedObjGuard {
                hdc: tmp_dc,
                prev: prev_tmp,
                owned: HGDIOBJ(tmp_bmp.0),
            };
            BitBlt(tmp_dc, 0, 0, w, h, screen_dc, x, y, SRCCOPY)
                .map_err(|e| format!("BitBlt failed: {e}"))?;
            let _ = SetStretchBltMode(dst_dc, HALFTONE);
            let _ = SetBrushOrgEx(dst_dc, 0, 0, None);
            if !StretchBlt(dst_dc, 0, 0, dst_w, dst_h, tmp_dc, 0, 0, w, h, SRCCOPY).as_bool() {
                return Err("StretchBlt failed".to_string());
            }

            let _ = GdiFlush();
            let mut pixels = std::slice::from_raw_parts(bits_ptr as *const u8, byte_len).to_vec();
            for chunk in pixels.chunks_exact_mut(4) {
                chunk[3] = 0xFF;
            }
            Ok((pixels, dst_w, dst_h))
        }
    }

    fn resolve_single_fast_engine(source_lang: &str) -> Result<(OcrEngine, String), String> {
        let clean = source_lang.trim().to_ascii_lowercase();
        if !clean.is_empty() && clean != "auto" {
            if let Ok(langs) = OcrEngine::AvailableRecognizerLanguages() {
                if let Ok(count) = langs.Size() {
                    let prefix = format!("{clean}-");
                    for i in 0..count {
                        if let Ok(lang) = langs.GetAt(i) {
                            if let Ok(tag) = lang.LanguageTag() {
                                let tag_str = tag.to_string();
                                let tag_low = tag_str.to_ascii_lowercase();
                                if tag_low == clean || tag_low.starts_with(&prefix) {
                                    if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                                        return Ok((engine, tag_str));
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if let Ok(lang) = Language::CreateLanguage(&HSTRING::from(clean.as_str())) {
                if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                    let used = engine
                        .RecognizerLanguage()
                        .and_then(|l| l.LanguageTag())
                        .map(|s| s.to_string())
                        .unwrap_or(clean);
                    return Ok((engine, used));
                }
            }
            return Err(format!("ocr_lang_missing:{clean}"));
        }

        // For "auto", prefer English first if installed, otherwise user profile language.
        if let Ok(langs) = OcrEngine::AvailableRecognizerLanguages() {
            if let Ok(count) = langs.Size() {
                let mut first_opt = None;
                for i in 0..count {
                    if let Ok(lang) = langs.GetAt(i) {
                        if let Ok(tag) = lang.LanguageTag() {
                            let tag_str = tag.to_string();
                            if tag_str.to_ascii_lowercase().starts_with("en") {
                                if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                                    return Ok((engine, tag_str));
                                }
                            }
                            if first_opt.is_none() {
                                first_opt = Some((lang, tag_str));
                            }
                        }
                    }
                }
                if let Some((lang, tag_str)) = first_opt {
                    if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                        return Ok((engine, tag_str));
                    }
                }
            }
        }
        if let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() {
            let used = engine
                .RecognizerLanguage()
                .and_then(|l| l.LanguageTag())
                .map(|s| s.to_string())
                .unwrap_or_else(|_| "auto".to_string());
            return Ok((engine, used));
        }
        Err("no_ocr_language_installed".to_string())
    }

    #[derive(Clone, Copy)]
    struct CyrBox {
        x0: f32,
        y0: f32,
        x1: f32,
        y1: f32,
    }

    fn is_unmistakably_cyrillic_char(c: char) -> bool {
        // Excludes Cyrillic lookalikes of Latin letters (А,В,С,Е,Н,І,К,М,О,Р,Т,Х / а,с,е,і,о,р,у,х)
        // so Ukrainian/Russian OCR can never misclassify English "in"/"item" as Cyrillic via 'і'.
        matches!(
            c,
            'Б' | 'Г' | 'Д' | 'Ё' | 'Ж' | 'З' | 'И' | 'Й' | 'Л' | 'П' | 'У' | 'Ф' | 'Ц' | 'Ч'
                | 'Ш' | 'Щ' | 'Ъ' | 'Ы' | 'Ь' | 'Э' | 'Ю' | 'Я' | 'Ї' | 'Є' | 'Ґ'
                | 'б' | 'г' | 'д' | 'ё' | 'ж' | 'з' | 'и' | 'й' | 'л' | 'п' | 'ф' | 'ц' | 'ч'
                | 'ш' | 'щ' | 'ъ' | 'ы' | 'ь' | 'э' | 'ю' | 'я' | 'ї' | 'є' | 'ґ'
        )
    }

    fn is_authentic_cyrillic_token(raw: &str) -> bool {
        let trimmed = raw.trim_matches(|c: char| !c.is_alphabetic() && !c.is_ascii_digit());
        if trimmed.is_empty() {
            return false;
        }
        let mut cyr = 0usize;
        let mut uniq_cyr = 0usize;
        let mut digits = 0usize;
        for c in trimmed.chars() {
            if ('\u{0400}'..='\u{04FF}').contains(&c) {
                cyr += 1;
                if is_unmistakably_cyrillic_char(c) {
                    uniq_cyr += 1;
                }
            } else if c.is_ascii_digit() {
                digits += 1;
            }
        }
        if cyr == 0 || digits > 0 {
            return false;
        }
        if uniq_cyr >= 1 {
            return true;
        }
        // Pure-homoglyph real Russian/Ukrainian words (composed only of а,в,е,к,м,н,о,р,с,т,у,х,і)
        let low: String = trimmed.chars().flat_map(|c| c.to_lowercase()).collect();
        matches!(
            low.as_str(),
            "а" | "в" | "к" | "о" | "с" | "у" | "не" | "на" | "по" | "то" | "но" | "он" | "та"
                | "це" | "як" | "окно" | "окна" | "тема" | "море" | "место" | "текст" | "скоро"
                | "карта" | "маска" | "атака" | "слово" | "снова" | "около" | "кроме" | "экран"
                | "меню" | "звук" | "сеть" | "сцена" | "сцены" | "хром" | "курс" | "рост"
        )
    }

    fn resolve_cyrillic_guard_engines(source_lang: &str) -> Vec<OcrEngine> {
        let clean = source_lang.trim().to_ascii_lowercase();
        if clean.starts_with("ru") || clean.starts_with("uk") {
            return Vec::new();
        }
        let mut out = Vec::new();
        let Ok(langs) = OcrEngine::AvailableRecognizerLanguages() else {
            return out;
        };
        let Ok(count) = langs.Size() else {
            return out;
        };
        let mut has_ru = false;
        let mut has_uk = false;
        for i in 0..count {
            if let Ok(lang) = langs.GetAt(i) {
                if let Ok(tag) = lang.LanguageTag() {
                    let low = tag.to_string().to_ascii_lowercase();
                    if !has_ru && (low == "ru" || low.starts_with("ru-")) {
                        if let Ok(eng) = OcrEngine::TryCreateFromLanguage(&lang) {
                            out.push(eng);
                            has_ru = true;
                        }
                    } else if !has_uk && (low == "uk" || low.starts_with("uk-")) {
                        if let Ok(eng) = OcrEngine::TryCreateFromLanguage(&lang) {
                            out.push(eng);
                            has_uk = true;
                        }
                    }
                }
            }
        }
        out
    }

    fn collect_cyrillic_boxes_from_result(
        res: &windows::Media::Ocr::OcrResult,
        out: &mut Vec<CyrBox>,
    ) {
        let Ok(lines) = res.Lines() else {
            return;
        };
        let lcount = lines.Size().unwrap_or(0);
        for li in 0..lcount {
            let Ok(line) = lines.GetAt(li) else {
                continue;
            };
            let Ok(words) = line.Words() else {
                continue;
            };
            let wcount = words.Size().unwrap_or(0);
            for wi in 0..wcount {
                let Ok(w) = words.GetAt(wi) else {
                    continue;
                };
                let Ok(txt) = w.Text() else {
                    continue;
                };
                if !is_authentic_cyrillic_token(&txt.to_string()) {
                    continue;
                }
                if let Ok(r) = w.BoundingRect() {
                    if r.Width > 0.5 && r.Height > 0.5 {
                        out.push(CyrBox {
                            x0: r.X,
                            y0: r.Y,
                            x1: r.X + r.Width,
                            y1: r.Y + r.Height,
                        });
                    }
                }
            }
        }
    }

    fn overlaps_cyrillic_box(wx0: f32, wy0: f32, wx1: f32, wy1: f32, cyr_boxes: &[CyrBox]) -> bool {
        let w_area = ((wx1 - wx0).max(1.0)) * ((wy1 - wy0).max(1.0));
        for cb in cyr_boxes {
            let ix0 = wx0.max(cb.x0);
            let iy0 = wy0.max(cb.y0);
            let ix1 = wx1.min(cb.x1);
            let iy1 = wy1.min(cb.y1);
            if ix1 > ix0 && iy1 > iy0 {
                let inter = (ix1 - ix0) * (iy1 - iy0);
                let c_area = ((cb.x1 - cb.x0).max(1.0)) * ((cb.y1 - cb.y0).max(1.0));
                if inter >= 0.30 * w_area.min(c_area) {
                    return true;
                }
            }
        }
        false
    }

    fn extract_positioned_lines(
        engine: &OcrEngine,
        cyr_guard_engines: &[OcrEngine],
        bitmap: &SoftwareBitmap,
        cap_w: i32,
        cap_h: i32,
        orig_w: i32,
        orig_h: i32,
        source_lang: &str,
    ) -> Result<Vec<OcrPositionedLine>, String> {
        // Launch source OCR and Cyrillic guard OCR concurrently on WinRT threadpool.
        let src_async = engine
            .RecognizeAsync(bitmap)
            .map_err(|e| format!("RecognizeAsync failed: {e}"))?;
        let cyr_asyncs: Vec<_> = cyr_guard_engines
            .iter()
            .filter_map(|ce| ce.RecognizeAsync(bitmap).ok())
            .collect();

        let result = src_async
            .get()
            .map_err(|e| format!("OCR recognition failed: {e}"))?;
        let mut cyr_boxes: Vec<CyrBox> = Vec::new();
        for op in cyr_asyncs {
            if let Ok(cres) = op.get() {
                collect_cyrillic_boxes_from_result(&cres, &mut cyr_boxes);
            }
        }

        let lines_vec = result.Lines().map_err(|e| e.to_string())?;
        let count = lines_vec.Size().map_err(|e| e.to_string())?;
        let check_en = source_lang.trim().is_empty()
            || source_lang.eq_ignore_ascii_case("en")
            || source_lang.eq_ignore_ascii_case("auto");
        let mut out = Vec::with_capacity(count as usize);

        for i in 0..count {
            let Ok(line) = lines_vec.GetAt(i) else {
                continue;
            };
            let Ok(words) = line.Words() else {
                continue;
            };
            let wcount = words.Size().unwrap_or(0);
            if wcount == 0 {
                continue;
            }

            let mut kept_words: Vec<String> = Vec::with_capacity(wcount as usize);
            let mut min_x = f32::MAX;
            let mut min_y = f32::MAX;
            let mut max_x = f32::MIN;
            let mut max_y = f32::MIN;

            for wi in 0..wcount {
                let Ok(word) = words.GetAt(wi) else {
                    continue;
                };
                let Ok(wtxt_hs) = word.Text() else {
                    continue;
                };
                let wtxt = wtxt_hs.to_string();
                let wtrim = wtxt.trim();
                if wtrim.is_empty() {
                    continue;
                }
                let Ok(r) = word.BoundingRect() else {
                    continue;
                };
                if r.Width <= 0.5 || r.Height <= 0.5 {
                    continue;
                }

                // Drop any word box where native Russian/Ukrainian OCR found authentic Cyrillic
                // (unless it is a verified uniquely-Latin English dictionary word).
                if !cyr_boxes.is_empty()
                    && overlaps_cyrillic_box(r.X, r.Y, r.X + r.Width, r.Y + r.Height, &cyr_boxes)
                {
                    let keep_as_en = check_en
                        && crate::translator::is_verified_uniquely_english_word(wtrim);
                    if !keep_as_en {
                        continue;
                    }
                }

                kept_words.push(wtrim.to_string());
                min_x = min_x.min(r.X);
                min_y = min_y.min(r.Y);
                max_x = max_x.max(r.X + r.Width);
                max_y = max_y.max(r.Y + r.Height);
            }

            if kept_words.is_empty() || min_x >= max_x || min_y >= max_y {
                continue;
            }
            let Some((clamped_x, clamped_y, clamped_w, clamped_h)) = map_padded_ocr_box_to_monitor(
                min_x,
                min_y,
                max_x,
                max_y,
                OCR_BORDER_PAD,
                cap_w,
                cap_h,
                orig_w,
                orig_h,
            ) else {
                continue;
            };
            let joined = kept_words.join(" ");

            out.push(OcrPositionedLine {
                text: joined,
                x: clamped_x,
                y: clamped_y,
                w: clamped_w,
                h: clamped_h,
            });
        }
        Ok(out)
    }

    pub fn recognize_bgra_positioned_lines(
        pixels: &[u8],
        cap_w: i32,
        cap_h: i32,
        orig_w: i32,
        orig_h: i32,
        source_lang: &str,
    ) -> Result<(Vec<OcrPositionedLine>, String), String> {
        let _com = ComGuard::init()?;
        let (engine, used_tag) = resolve_single_fast_engine(source_lang)?;
        let cyr_guards = resolve_cyrillic_guard_engines(&used_tag);
        let bg_luma = estimate_bg_luma(pixels, cap_w, cap_h);
        let (padded, pad_w, pad_h) = pad_bgra_border(pixels, cap_w, cap_h, OCR_BORDER_PAD)?;
        let bitmap = software_bitmap_from_bgra(&padded, pad_w, pad_h)?;

        let mut lines = extract_positioned_lines(
            &engine,
            &cyr_guards,
            &bitmap,
            cap_w,
            cap_h,
            orig_w,
            orig_h,
            source_lang,
        )?;
        if lines.is_empty() && bg_luma < DARK_BG_LUMA_THRESHOLD {
            let inverted = invert_bgra_rgb(&padded);
            if let Ok(inv_bmp) = software_bitmap_from_bgra(&inverted, pad_w, pad_h) {
                if let Ok(inv_lines) = extract_positioned_lines(
                    &engine,
                    &cyr_guards,
                    &inv_bmp,
                    cap_w,
                    cap_h,
                    orig_w,
                    orig_h,
                    source_lang,
                ) {
                    if !inv_lines.is_empty() {
                        lines = inv_lines;
                    }
                }
            }
        }
        Ok((lines, used_tag))
    }
}

#[cfg(not(windows))]
mod win_ocr {
    use super::{OcrLanguageInfo, OcrOverlayBounds, OcrResultPayload};

    pub fn get_cursor_monitor_bounds() -> Result<OcrOverlayBounds, String> {
        Err("Screen OCR is supported only on Windows".to_string())
    }
    pub fn list_installed_ocr_languages() -> Result<Vec<OcrLanguageInfo>, String> {
        Ok(Vec::new())
    }
    pub fn capture_screen_rect_bgra_1to1(
        _x: i32,
        _y: i32,
        _w: i32,
        _h: i32,
    ) -> Result<Vec<u8>, String> {
        Err("Screen OCR is supported only on Windows".to_string())
    }
    pub fn recognize_screen_region(
        _x: i32,
        _y: i32,
        _w: i32,
        _h: i32,
        _lang_tag: Option<&str>,
    ) -> Result<OcrResultPayload, String> {
        Err("Screen OCR is supported only on Windows".to_string())
    }
    pub fn recognize_encoded_image_bytes(
        _bytes: &[u8],
        _lang_tag: Option<&str>,
    ) -> Result<OcrResultPayload, String> {
        Err("Screen OCR is supported only on Windows".to_string())
    }
    pub fn capture_monitor_for_ar_ocr(
        _x: i32,
        _y: i32,
        _w: i32,
        _h: i32,
    ) -> Result<(Vec<u8>, i32, i32), String> {
        Err("Screen OCR is supported only on Windows".to_string())
    }
    pub fn recognize_bgra_positioned_lines(
        _pixels: &[u8],
        _cap_w: i32,
        _cap_h: i32,
        _orig_w: i32,
        _orig_h: i32,
        _source_lang: &str,
    ) -> Result<(Vec<super::OcrPositionedLine>, String), String> {
        Err("Screen OCR is supported only on Windows".to_string())
    }
}

pub(crate) fn capture_monitor_for_ar_ocr(
    x: i32,
    y: i32,
    w: i32,
    h: i32,
) -> Result<(Vec<u8>, i32, i32), String> {
    win_ocr::capture_monitor_for_ar_ocr(x, y, w, h)
}

pub(crate) fn recognize_bgra_positioned_lines(
    pixels: &[u8],
    cap_w: i32,
    cap_h: i32,
    orig_w: i32,
    orig_h: i32,
    source_lang: &str,
) -> Result<(Vec<OcrPositionedLine>, String), String> {
    win_ocr::recognize_bgra_positioned_lines(pixels, cap_w, cap_h, orig_w, orig_h, source_lang)
}

pub(crate) fn get_cursor_monitor_physical_bounds() -> Result<(i32, i32, i32, i32), String> {
    let b = win_ocr::get_cursor_monitor_bounds()?;
    Ok((b.origin_x, b.origin_y, b.width, b.height))
}

pub(crate) fn capture_screen_rect_bgra_1to1(
    x: i32,
    y: i32,
    w: i32,
    h: i32,
) -> Result<Vec<u8>, String> {
    win_ocr::capture_screen_rect_bgra_1to1(x, y, w, h)
}

pub fn hide_ocr_overlay(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = win.hide();
    }
}

fn ensure_overlay_window(app: &tauri::AppHandle) -> Result<tauri::WebviewWindow, String> {
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        return Ok(win);
    }

    let win = tauri::WebviewWindowBuilder::new(
        app,
        OVERLAY_LABEL,
        tauri::WebviewUrl::App("ocr-overlay.html".into()),
    )
    .title("Slate OCR Overlay")
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .visible(false)
    .build()
    .map_err(|e| format!("Failed to create OCR overlay: {e}"))?;

    let win_for_events = win.clone();
    win.on_window_event(move |event| {
        if let tauri::WindowEvent::Focused(false) = event {
            let elapsed = now_ms().saturating_sub(LAST_OVERLAY_SHOWN_MS.load(Ordering::Relaxed));
            if elapsed >= FOCUS_GRACE_MS {
                let _ = win_for_events.hide();
            }
        }
    });

    Ok(win)
}

pub fn open_ocr_overlay(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(OVERLAY_LABEL) {
        if existing.is_visible().unwrap_or(false) {
            let _ = existing.hide();
            return Ok(());
        }
    }

    if OCR_OPENING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(());
    }
    let _opening_guard = OcrOpeningGuard;

    let bounds = win_ocr::get_cursor_monitor_bounds()?;
    if let Some(state) = app.try_state::<OcrOverlayState>() {
        if let Ok(mut guard) = state.0.lock() {
            *guard = bounds;
        }
    }

    // Must run off the UI thread so WebviewWindowBuilder::build() never deadlocks/fail-fasts WebView2.
    let win = ensure_overlay_window(app)?;
    let languages = win_ocr::list_installed_ocr_languages().unwrap_or_default();

    LAST_OVERLAY_SHOWN_MS.store(now_ms(), Ordering::Relaxed);
    let _ = win.set_position(PhysicalPosition::new(bounds.origin_x, bounds.origin_y));
    let _ = win.set_size(PhysicalSize::new(bounds.width as u32, bounds.height as u32));
    let _ = win.show();
    let _ = win.set_position(PhysicalPosition::new(bounds.origin_x, bounds.origin_y));
    let _ = win.set_size(PhysicalSize::new(bounds.width as u32, bounds.height as u32));
    let _ = win.set_focus();
    let _ = app.emit_to(
        OVERLAY_LABEL,
        "slate://ocr-overlay-opened",
        OcrOverlayOpenedPayload { languages },
    );
    Ok(())
}

#[tauri::command]
pub async fn start_screen_ocr(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_ocr_overlay(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn cancel_screen_ocr(app: tauri::AppHandle) -> Result<(), String> {
    hide_ocr_overlay(&app);
    Ok(())
}

#[tauri::command]
pub async fn get_ocr_languages() -> Result<Vec<OcrLanguageInfo>, String> {
    tauri::async_runtime::spawn_blocking(win_ocr::list_installed_ocr_languages)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn complete_screen_ocr(
    app: tauri::AppHandle,
    overlay_state: tauri::State<'_, OcrOverlayState>,
    clipboard_state: tauri::State<'_, crate::clipboard::ClipboardState>,
    norm_x: f64,
    norm_y: f64,
    norm_w: f64,
    norm_h: f64,
    lang: Option<String>,
) -> Result<OcrResultPayload, String> {
    hide_ocr_overlay(&app);

    let bounds = overlay_state
        .0
        .lock()
        .map(|g| *g)
        .map_err(|_| "OcrOverlayState lock poisoned".to_string())?;
    let (x, y, w, h) = norm_rect_to_physical(
        bounds.origin_x,
        bounds.origin_y,
        bounds.width,
        bounds.height,
        norm_x,
        norm_y,
        norm_w,
        norm_h,
    )?;

    let lang_owned = lang;
    let res = tauri::async_runtime::spawn_blocking(move || {
        // Wait briefly so DWM removes the translucent overlay before screen capture.
        std::thread::sleep(std::time::Duration::from_millis(55));
        win_ocr::recognize_screen_region(x, y, w, h, lang_owned.as_deref())
    })
    .await
    .map_err(|e| e.to_string())??;

    if !res.text.is_empty() {
        let _ = crate::clipboard::store_and_write_text_to_clipboard(&app, &clipboard_state, &res.text);
        crate::island::push_ocr_toast(&app, true, res.text.clone());
    } else {
        crate::island::push_ocr_toast(&app, false, String::new());
    }
    Ok(res)
}

#[tauri::command]
pub async fn complete_screen_ocr_translate(
    app: tauri::AppHandle,
    overlay_state: tauri::State<'_, OcrOverlayState>,
    clipboard_state: tauri::State<'_, crate::clipboard::ClipboardState>,
    norm_x: f64,
    norm_y: f64,
    norm_w: f64,
    norm_h: f64,
    lang: Option<String>,
) -> Result<OcrResultPayload, String> {
    hide_ocr_overlay(&app);

    let bounds = overlay_state
        .0
        .lock()
        .map(|g| *g)
        .map_err(|_| "OcrOverlayState lock poisoned".to_string())?;
    let (x, y, w, h) = norm_rect_to_physical(
        bounds.origin_x,
        bounds.origin_y,
        bounds.width,
        bounds.height,
        norm_x,
        norm_y,
        norm_w,
        norm_h,
    )?;

    let preferred_src = lang.filter(|s| !s.trim().is_empty() && !s.eq_ignore_ascii_case("auto"));
    let fallback_src = app
        .try_state::<crate::settings::SettingsState>()
        .map(|s| s.translator_settings().source_lang)
        .unwrap_or_else(|| "en".to_string());
    let ocr_lang = preferred_src.or_else(|| {
        if fallback_src == "auto" {
            None
        } else {
            Some(fallback_src)
        }
    });

    let res = tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(std::time::Duration::from_millis(55));
        win_ocr::recognize_screen_region(x, y, w, h, ocr_lang.as_deref())
    })
    .await
    .map_err(|e| e.to_string())??;

    if res.text.trim().is_empty() {
        crate::island::push_ocr_toast(&app, false, String::new());
        return Ok(res);
    }

    let joined = crate::translator::collapse_region_lines_for_translation(&res.text);
    match crate::translator::translate_single_region_text(&app, &joined, &res.language).await {
        Ok((translated, badge)) => {
            let _ = crate::clipboard::store_and_write_text_to_clipboard(
                &app,
                &clipboard_state,
                &translated,
            );
            crate::island::push_translate_toast(&app, true, badge, translated.clone());
            Ok(OcrResultPayload {
                text: translated,
                language: res.language,
                lines_count: res.lines_count,
            })
        }
        Err(err_msg) => {
            let _ = crate::clipboard::store_and_write_text_to_clipboard(
                &app,
                &clipboard_state,
                &res.text,
            );
            crate::island::push_translate_toast(&app, false, String::new(), err_msg);
            Ok(res)
        }
    }
}

#[tauri::command]
pub async fn ocr_clipboard_image(
    app: tauri::AppHandle,
    clipboard_state: tauri::State<'_, crate::clipboard::ClipboardState>,
    image_id: String,
    lang: Option<String>,
) -> Result<OcrResultPayload, String> {
    let app_for_read = app.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let bmp = crate::clipboard::read_clipboard_image_bmp_bytes(&app_for_read, &image_id)?;
        win_ocr::recognize_encoded_image_bytes(&bmp, lang.as_deref())
    })
    .await
    .map_err(|e| e.to_string())??;

    if !res.text.is_empty() {
        let _ = crate::clipboard::store_and_write_text_to_clipboard(&app, &clipboard_state, &res.text);
        crate::island::push_ocr_toast(&app, true, res.text.clone());
    } else {
        crate::island::push_ocr_toast(&app, false, String::new());
    }
    Ok(res)
}

#[tauri::command]
pub async fn ocr_image_bytes(
    app: tauri::AppHandle,
    clipboard_state: tauri::State<'_, crate::clipboard::ClipboardState>,
    data_base64: String,
    lang: Option<String>,
) -> Result<OcrResultPayload, String> {
    let res = tauri::async_runtime::spawn_blocking(move || {
        let bytes = crate::note_media::decode_base64_with_limit(&data_base64, MAX_OCR_BASE64_BYTES)?;
        win_ocr::recognize_encoded_image_bytes(&bytes, lang.as_deref())
    })
    .await
    .map_err(|e| e.to_string())??;

    if !res.text.is_empty() {
        let _ = crate::clipboard::store_and_write_text_to_clipboard(&app, &clipboard_state, &res.text);
    }
    Ok(res)
}

#[tauri::command]
pub fn ai_panel_inject_text(
    app: tauri::AppHandle,
    panel_id: Option<String>,
    text: String,
) -> Result<bool, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }

    let target_wv = if let Some(id) = panel_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        app.get_webview(id)
    } else {
        ["ai-drawer-gemini", "ai-drawer-chatgpt", "ai-drawer-claude"]
            .iter()
            .find_map(|id| app.get_webview(id))
    };

    let Some(wv) = target_wv else {
        return Ok(false);
    };

    let text_json = serde_json::to_string(&text).map_err(|e| e.to_string())?;
    let js = format!(
        r#"
(() => {{
  const TEXT = {text_json};
  const SELECTORS = [
    'rich-textarea .ql-editor[contenteditable="true"]',
    '#prompt-textarea',
    'div.ProseMirror[contenteditable="true"]',
    'textarea:not([disabled]):not([readonly])',
    '[contenteditable="true"][role="textbox"]'
  ];

  function isVisible(el) {{
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 10 && rect.height > 10;
  }}

  function findInput() {{
    for (const sel of SELECTORS) {{
      const nodes = document.querySelectorAll(sel);
      for (const node of nodes) {{
        if (isVisible(node)) return node;
      }}
    }}
    return null;
  }}

  function insertIntoInput(el) {{
    try {{ window.focus(); }} catch {{}}
    try {{ el.focus(); }} catch {{}}

    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'INPUT') {{
      const before = String(el.value || '');
      let inserted = false;
      try {{
        if (typeof el.setSelectionRange === 'function') {{
          el.setSelectionRange(before.length, before.length);
        }}
        inserted = Boolean(document.execCommand('insertText', false, TEXT));
      }} catch {{}}
      if (!inserted || String(el.value || '') === before) {{
        const proto = tag === 'TEXTAREA' ? window.HTMLTextAreaElement?.prototype : window.HTMLInputElement?.prototype;
        const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
        const nextVal = before ? (before.endsWith('\n') || before.endsWith(' ') ? before + TEXT : before + '\n' + TEXT) : TEXT;
        if (setter) setter.call(el, nextVal);
        else el.value = nextVal;
        el.dispatchEvent(new Event('input', {{ bubbles: true }}));
        el.dispatchEvent(new Event('change', {{ bubbles: true }}));
      }}
      return true;
    }}

    if (el.isContentEditable) {{
      const before = String(el.innerText || el.textContent || '');
      try {{
        const sel = window.getSelection();
        if (sel) {{
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }}
      }} catch {{}}
      let inserted = false;
      try {{
        inserted = Boolean(document.execCommand('insertText', false, TEXT));
      }} catch {{}}
      if (!inserted || String(el.innerText || el.textContent || '') === before) {{
        const p = document.createElement('p');
        p.textContent = TEXT;
        el.appendChild(p);
      }}
      try {{
        el.dispatchEvent(new InputEvent('input', {{ bubbles: true, inputType: 'insertText', data: TEXT }}));
      }} catch {{
        el.dispatchEvent(new Event('input', {{ bubbles: true }}));
      }}
      return true;
    }}
    return false;
  }}

  let attempt = 0;
  function tryOnce() {{
    attempt += 1;
    const el = findInput();
    if (el && insertIntoInput(el)) return;
    if (attempt < 5) {{
      setTimeout(tryOnce, 250);
    }}
  }}
  tryOnce();
}})();
"#
    );

    let _ = wv.set_focus();
    wv.eval(js).map_err(|e| e.to_string())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::{
        assemble_ocr_lines, compute_ocr_capture_dims, estimate_bg_luma, invert_bgra_rgb,
        norm_rect_to_physical, pad_bgra_border, score_ocr_result, select_auto_candidate_tags,
    };

    #[test]
    fn maps_normalized_rect_to_clamped_physical_coordinates() {
        // Negative secondary monitor origin to the left of primary.
        let r = norm_rect_to_physical(-1920, 0, 1920, 1080, 0.25, 0.5, 0.5, 0.25).unwrap();
        assert_eq!(r, (-1440, 540, 960, 270));

        // Slightly overflowing values clamp safely to monitor bounds.
        let clamped = norm_rect_to_physical(0, 0, 1000, 500, 0.8, 0.9, 0.5, 0.5).unwrap();
        assert_eq!(clamped, (800, 450, 200, 50));

        // Tiny accidental clicks or NaN are rejected.
        assert!(norm_rect_to_physical(0, 0, 1000, 500, 0.1, 0.1, 0.002, 0.002).is_err());
        assert!(norm_rect_to_physical(0, 0, 1000, 500, f64::NAN, 0.0, 0.5, 0.5).is_err());
    }

    #[test]
    fn upscales_small_regions_2x_and_keeps_large_regions_1x() {
        assert_eq!(compute_ocr_capture_dims(300, 80).unwrap(), (600, 160, true));
        assert_eq!(compute_ocr_capture_dims(900, 100).unwrap(), (1800, 200, true));
        assert_eq!(compute_ocr_capture_dims(1000, 400).unwrap(), (1000, 400, false));
        assert!(compute_ocr_capture_dims(4, 100).is_err());
        assert!(compute_ocr_capture_dims(9000, 100).is_err());
    }

    #[test]
    fn assembles_multiline_ocr_text_preserving_breaks_and_dropping_blanks() {
        let lines = vec![
            "  First line  ".to_string(),
            "".to_string(),
            "   ".to_string(),
            "Second line".to_string(),
            "Third line\t".to_string(),
        ];
        let (text, count) = assemble_ocr_lines(&lines);
        assert_eq!(count, 3);
        assert_eq!(text, "First line\nSecond line\nThird line");

        let (empty_text, empty_count) = assemble_ocr_lines(&["   ".to_string()]);
        assert_eq!(empty_count, 0);
        assert_eq!(empty_text, "");
    }

    #[test]
    fn scores_russian_text_above_garbled_english_ocr() {
        let ru_score = score_ocr_result("Как проверить Этап 4", "ru-RU");
        let garbled_en_score = score_ocr_result("KaK npoBepMTb 3Tan 4", "en-US");
        assert!(
            ru_score > garbled_en_score,
            "expected ru_score ({ru_score}) > garbled_en_score ({garbled_en_score})"
        );
        assert_eq!(score_ocr_result("   ", "ru-RU"), -10_000);

        // Specific-letter tie-break between Russian and Ukrainian.
        assert!(
            score_ocr_result("Привіт їжак", "uk-UA") > score_ocr_result("Привіт їжак", "ru-RU")
        );
        assert!(
            score_ocr_result("Подъезд ёлка", "ru-RU") > score_ocr_result("Подъезд ёлка", "uk-UA")
        );

        let picked = select_auto_candidate_tags(&[
            "en-US".to_string(),
            "de-DE".to_string(),
            "ru-RU".to_string(),
            "uk-UA".to_string(),
        ]);
        assert_eq!(picked, vec!["ru-RU", "uk-UA", "en-US"]);
    }

    #[test]
    fn scores_clean_english_text_above_mixed_script_cyrillic_ocr() {
        let en_score = score_ocr_result("Hello world settings", "en-US");
        let mixed_ru_score = score_ocr_result("Неllo wоrld sеttings", "ru-RU");
        let clean_ru_score = score_ocr_result("Hello world settings", "ru-RU");
        assert!(
            en_score > mixed_ru_score,
            "expected en_score ({en_score}) > mixed_ru_score ({mixed_ru_score})"
        );
        assert!(
            en_score > clean_ru_score,
            "expected en_score ({en_score}) > clean_ru_score ({clean_ru_score})"
        );
    }

    #[test]
    fn pads_bgra_border_and_inverts_dark_background() {
        // 4x3 dark background [B=20, G=30, R=40, A=255] with a white interior pixel at (1, 1).
        let mut src = vec![20u8, 30, 40, 255].repeat(12);
        let luma = estimate_bg_luma(&src, 4, 3);
        assert!(luma < 95, "expected dark luma < 95, got {luma}");

        let inner_idx = (1 * 4 + 1) * 4;
        src[inner_idx..inner_idx + 4].copy_from_slice(&[255, 255, 255, 255]);

        let (padded, pw, ph) = pad_bgra_border(&src, 4, 3, 16).unwrap();
        assert_eq!((pw, ph), (36, 35));
        assert_eq!(padded.len(), (36 * 35 * 4) as usize);
        // Top-left padded corner matches border color and interior pixel is copied intact.
        assert_eq!(&padded[0..4], &[20, 30, 40, 255]);
        let dst_inner = ((16 + 1) * pw as usize + (16 + 1)) * 4;
        assert_eq!(&padded[dst_inner..dst_inner + 4], &[255, 255, 255, 255]);

        let inv = invert_bgra_rgb(&padded);
        assert_eq!(inv.len(), padded.len());
        assert_eq!(&inv[0..4], &[235, 225, 215, 255]);
        assert_eq!(&inv[dst_inner..dst_inner + 4], &[0, 0, 0, 255]);
    }

    #[test]
    fn extracts_first_url_from_multiline_ocr_text() {
        assert_eq!(
            super::extract_first_url("Посмотри тут https://example.com/test?a=1.").as_deref(),
            Some("https://example.com/test?a=1")
        );
        assert_eq!(
            super::extract_first_url("https: //github.com/showmodl/slate").as_deref(),
            Some("https://github.com/showmodl/slate")
        );
        assert_eq!(
            super::extract_first_url("www.youtube.com/watch?v=dQw4w9WgXcQ").as_deref(),
            Some("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
        );
        assert_eq!(
            super::extract_first_url("github.com/showmodl/slate/releases").as_deref(),
            Some("https://github.com/showmodl/slate/releases")
        );
        assert_eq!(
            super::extract_first_url("t.me/telegram").as_deref(),
            Some("https://t.me/telegram")
        );
        assert_eq!(
            super::extract_first_url("Wiki: (https://en.wikipedia.org/wiki/Rust_(language)).").as_deref(),
            Some("https://en.wikipedia.org/wiki/Rust_(language)")
        );
        assert_eq!(super::extract_first_url("напиши на test@gmail.com"), None);
        assert_eq!(super::extract_first_url("файл main.rs версия v2.2.1"), None);
        assert_eq!(super::extract_first_url("обычный текст"), None);
    }

    #[test]
    fn inverse_scales_2k_and_4k_ocr_boxes_accurately_across_dpi_and_multimonitor() {
        // 1. 2560x1440 (2K @ 125% or 150% Windows DPI — physical monitor bounds are 2560x1440):
        // Downscales cleanly 4:3 -> 1920x1080 (scale = 1.3333333333).
        let (cap_w, cap_h) = super::compute_ar_capture_dims(2560, 1440).unwrap();
        assert_eq!((cap_w, cap_h), (1920, 1080));

        // Simulate physical boxes at top-left, center (125% DPI ~25px font), and far bottom-right
        // on a secondary 2K monitor shifted to origin (-2560, 0) or (1920, 180).
        for &(mon_origin_x, mon_origin_y) in &[(0, 0), (-2560, 0), (1920, 180)] {
            for &(phys_x, phys_y, phys_w, phys_h) in &[
                (24, 32, 320, 28),      // top-left HUD / menu title (125% DPI)
                (1120, 680, 460, 36),   // center item tooltip (150% DPI)
                (2180, 1364, 356, 44),  // bottom-right corner prompt near 2560x1440 edge
            ] {
                let pad = super::OCR_BORDER_PAD;
                let bmp_x0 = (phys_x as f64) * (cap_w as f64 / 2560.0) + (pad as f64);
                let bmp_y0 = (phys_y as f64) * (cap_h as f64 / 1440.0) + (pad as f64);
                let bmp_x1 =
                    ((phys_x + phys_w) as f64) * (cap_w as f64 / 2560.0) + (pad as f64);
                let bmp_y1 =
                    ((phys_y + phys_h) as f64) * (cap_h as f64 / 1440.0) + (pad as f64);

                let (mx, my, mw, mh) = super::map_padded_ocr_box_to_monitor(
                    bmp_x0 as f32,
                    bmp_y0 as f32,
                    bmp_x1 as f32,
                    bmp_y1 as f32,
                    pad,
                    cap_w,
                    cap_h,
                    2560,
                    1440,
                )
                .unwrap();

                assert!((mx - phys_x).abs() <= 1, "x drift on 2K: got {mx}, expected {phys_x}");
                assert!((my - phys_y).abs() <= 1, "y drift on 2K: got {my}, expected {phys_y}");
                assert!((mw - phys_w).abs() <= 1, "w drift on 2K: got {mw}, expected {phys_w}");
                assert!((mh - phys_h).abs() <= 1, "h drift on 2K: got {mh}, expected {phys_h}");

                // Screen-space coordinate on UpdateLayeredWindow positioned at (mon_origin_x, mon_origin_y):
                let screen_x = mon_origin_x + mx;
                let screen_y = mon_origin_y + my;
                assert!((screen_x - (mon_origin_x + phys_x)).abs() <= 1);
                assert!((screen_y - (mon_origin_y + phys_y)).abs() <= 1);
            }
        }

        // 2. 3840x2160 (4K @ 150% or 200% DPI) -> 1920x1080 (exact 2.0x factor).
        assert_eq!(super::compute_ar_capture_dims(3840, 2160).unwrap(), (1920, 1080));
        let mapped_4k = super::map_padded_ocr_box_to_monitor(
            16.0 + 1800.0,
            16.0 + 1000.0,
            16.0 + 1900.0,
            16.0 + 1030.0,
            16,
            1920,
            1080,
            3840,
            2160,
        )
        .unwrap();
        assert_eq!(mapped_4k, (3600, 2000, 200, 60));
    }
}
