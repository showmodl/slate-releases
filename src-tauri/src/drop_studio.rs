use serde::{Deserialize, Serialize};
use std::collections::hash_map::RandomState;
use std::fs::{self, File};
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Shutdown, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};

const MAX_QR_BYTES: usize = 2048;
const QR_QUIET_ZONE: usize = 4;
const AUTO_STOP_MS: u64 = 10 * 60 * 1000;
const MAX_UPLOAD_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 64 * 1024;
const MAX_HEADER_BYTES: usize = 32 * 1024;
const MAX_CONCURRENT_CONNS: usize = 16;
const MAX_RECEIVED_ITEMS: usize = 100;
const MAX_FILENAME_CHARS: usize = 180;

static ITEM_SEQ: AtomicU64 = AtomicU64::new(1);
static TOKEN_SEQ: AtomicU64 = AtomicU64::new(1);
static ACTIVE_CONNS: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedFileEntry {
    pub id: String,
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceivedDropItem {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub path: Option<String>,
    pub text: Option<String>,
    pub size_bytes: u64,
    pub received_at_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DropStatusPayload {
    pub running: bool,
    pub port: u16,
    pub token: String,
    pub url: String,
    pub lan_ip: String,
    pub loopback_warning: bool,
    pub save_dir: String,
    pub expires_at_ms: u64,
    pub remaining_sec: u64,
    pub qr_svg: String,
    pub shared_files: Vec<SharedFileEntry>,
    pub shared_text: String,
    pub received_items: Vec<ReceivedDropItem>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ManifestResponse {
    shared_text: String,
    shared_files: Vec<ManifestFile>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ManifestFile {
    id: String,
    name: String,
    size_bytes: u64,
}

struct DropInner {
    running: bool,
    session_gen: u64,
    port: u16,
    token: String,
    url: String,
    lan_ip: String,
    loopback_warning: bool,
    save_dir: Option<PathBuf>,
    expires_at_ms: u64,
    qr_svg: String,
    stop_flag: Option<Arc<AtomicBool>>,
    shared_files: Vec<SharedFileEntry>,
    shared_text: String,
    received_items: Vec<ReceivedDropItem>,
}

impl Default for DropInner {
    fn default() -> Self {
        Self {
            running: false,
            session_gen: 0,
            port: 0,
            token: String::new(),
            url: String::new(),
            lan_ip: String::new(),
            loopback_warning: false,
            save_dir: None,
            expires_at_ms: 0,
            qr_svg: String::new(),
            stop_flag: None,
            shared_files: Vec::new(),
            shared_text: String::new(),
            received_items: Vec::new(),
        }
    }
}

pub struct DropServerState {
    inner: Arc<Mutex<DropInner>>,
    ttl_cv: Arc<Condvar>,
}

impl Default for DropServerState {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(DropInner::default())),
            ttl_cv: Arc::new(Condvar::new()),
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn generate_session_token() -> String {
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u64(now_ms());
    hasher.write_u128(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    hasher.write_u32(std::process::id());
    hasher.write_u64(TOKEN_SEQ.fetch_add(1, Ordering::Relaxed));
    format!("{:08x}", (hasher.finish() & 0xffff_ffff) as u32)
}

fn next_item_id(prefix: &str) -> String {
    format!(
        "{}-{}-{}",
        prefix,
        now_ms(),
        ITEM_SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

fn default_save_dir(app: &AppHandle) -> PathBuf {
    let base = app
        .path()
        .download_dir()
        .ok()
        .or_else(|| std::env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join("Downloads")))
        .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join("Downloads")))
        .unwrap_or_else(std::env::temp_dir);
    base.join("Slate Drop")
}

fn display_save_dir(app: &AppHandle, configured: Option<&Path>) -> PathBuf {
    if let Some(dir) = configured
        && !dir.as_os_str().is_empty()
        && crate::storage::path_root_exists(dir)
    {
        return dir.to_path_buf();
    }
    default_save_dir(app)
}

fn ensure_save_dir(app: &AppHandle, configured: Option<&Path>) -> Result<PathBuf, String> {
    let fallback = default_save_dir(app);
    let requested = configured.and_then(|p| p.to_str());
    let (dir, fell_back) = crate::storage::prepare_export_dir(requested, &fallback)?;
    if fell_back {
        crate::diagnostics::record_warn(
            "ui",
            format!(
                "Drop Studio export dir unavailable ({}), fell back to {}",
                requested.unwrap_or(""),
                dir.display()
            ),
        );
    }
    Ok(dir)
}

fn build_status(app: &AppHandle, inner: &mut DropInner) -> DropStatusPayload {
    let save_dir = display_save_dir(app, inner.save_dir.as_deref());
    let now = now_ms();
    let remaining_sec = if inner.running && inner.expires_at_ms > now {
        (inner.expires_at_ms - now + 999) / 1000
    } else {
        0
    };
    DropStatusPayload {
        running: inner.running,
        port: inner.port,
        token: inner.token.clone(),
        url: inner.url.clone(),
        lan_ip: inner.lan_ip.clone(),
        loopback_warning: inner.loopback_warning,
        save_dir: save_dir.to_string_lossy().into_owned(),
        expires_at_ms: inner.expires_at_ms,
        remaining_sec,
        qr_svg: inner.qr_svg.clone(),
        shared_files: inner.shared_files.clone(),
        shared_text: inner.shared_text.clone(),
        received_items: inner.received_items.clone(),
    }
}

/// Generates a compact, crisp SVG QR code with a white quiet zone and black modules.
pub fn generate_qr_svg_inner(text: &str) -> Result<String, String> {
    if text.trim().is_empty() {
        return Err("QR text cannot be empty".to_string());
    }
    if text.len() > MAX_QR_BYTES {
        return Err(format!(
            "QR text exceeds {} bytes limit ({} bytes)",
            MAX_QR_BYTES,
            text.len()
        ));
    }

    let code = qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::M)
        .map_err(|e| format!("Failed to encode QR code: {e}"))?;

    let w = code.width();
    let total = w + QR_QUIET_ZONE * 2;
    let mut d = String::with_capacity(w * w / 2);

    for y in 0..w {
        let mut x = 0;
        while x < w {
            if code[(x, y)] == qrcode::Color::Dark {
                let start = x;
                while x < w && code[(x, y)] == qrcode::Color::Dark {
                    x += 1;
                }
                let run = x - start;
                use std::fmt::Write as _;
                let _ = write!(
                    d,
                    "M{} {}h{}v1h-{}z",
                    start + QR_QUIET_ZONE,
                    y + QR_QUIET_ZONE,
                    run,
                    run
                );
            } else {
                x += 1;
            }
        }
    }

    Ok(format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total} {total}" shape-rendering="crispEdges" role="img" aria-label="QR"><rect width="{total}" height="{total}" fill="#ffffff"/><path fill="#000000" d="{d}"/></svg>"##
    ))
}

#[tauri::command]
pub fn generate_qr_svg(text: String) -> Result<String, String> {
    generate_qr_svg_inner(&text)
}

/// Detects the primary non-loopback LAN IPv4 address using UDP routing probes.
pub fn detect_local_ipv4() -> (String, bool) {
    const PROBES: &[&str] = &[
        "8.8.8.8:80",
        "192.168.1.1:80",
        "10.0.0.1:80",
        "172.16.0.1:80",
    ];
    for target in PROBES {
        let Ok(sock) = UdpSocket::bind("0.0.0.0:0") else {
            continue;
        };
        if sock.connect(target).is_err() {
            continue;
        }
        if let Ok(addr) = sock.local_addr()
            && let IpAddr::V4(ipv4) = addr.ip()
            && !ipv4.is_loopback()
            && !ipv4.is_unspecified()
            && !ipv4.is_link_local()
        {
            return (ipv4.to_string(), false);
        }
    }
    ("127.0.0.1".to_string(), true)
}

pub fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn percent_encode_rfc5987(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for &b in input.as_bytes() {
        let unreserved = b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn is_windows_reserved_name(stem: &str) -> bool {
    let upper = stem.trim().to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn split_stem_ext(name: &str) -> (&str, Option<&str>) {
    if let Some(dot) = name.rfind('.')
        && dot > 0
        && dot + 1 < name.len()
    {
        let ext = &name[dot + 1..];
        if ext.chars().count() <= 16 && !ext.contains(' ') {
            return (&name[..dot], Some(ext));
        }
    }
    (name, None)
}

fn truncate_chars(s: &str, max_chars: usize) -> &str {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

/// Strips directory segments, path traversal tokens, and OS-forbidden characters.
pub fn sanitize_filename(raw: &str) -> String {
    let normalized = raw.replace('\\', "/");
    let leaf = normalized
        .rsplit('/')
        .find(|seg| !seg.is_empty())
        .unwrap_or("");
    let cleaned: String = leaf
        .chars()
        .map(|c| {
            if c.is_control()
                || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            {
                '_'
            } else {
                c
            }
        })
        .collect();

    let trimmed = cleaned.trim().trim_matches('.').trim();
    if trimmed.is_empty() || trimmed.chars().all(|c| c == '_' || c == '.') {
        return "file.bin".to_string();
    }

    let (raw_stem, raw_ext) = split_stem_ext(trimmed);
    let mut stem = raw_stem.trim().trim_end_matches(['.', ' ']).to_string();
    if stem.is_empty() {
        stem = "file".to_string();
    }
    if is_windows_reserved_name(&stem) {
        stem = format!("_{stem}");
    }

    if let Some(ext) = raw_ext {
        let clean_ext = ext.trim().trim_end_matches(['.', ' ']);
        let ext_len = clean_ext.chars().count();
        let max_stem = MAX_FILENAME_CHARS.saturating_sub(ext_len + 1).max(16);
        let stem_cut = truncate_chars(&stem, max_stem);
        format!("{stem_cut}.{clean_ext}")
    } else {
        truncate_chars(&stem, MAX_FILENAME_CHARS).to_string()
    }
}

/// Returns a non-colliding path inside `dir`, appending ` (1)`, ` (2)`, etc. when needed.
pub fn unique_path_in_dir(dir: &Path, filename: &str) -> PathBuf {
    let safe = sanitize_filename(filename);
    let candidate = dir.join(&safe);
    if !candidate.exists() {
        return candidate;
    }
    let (stem, ext) = split_stem_ext(&safe);
    for idx in 1..=10_000u32 {
        let numbered = match ext {
            Some(e) => format!("{stem} ({idx}).{e}"),
            None => format!("{stem} ({idx})"),
        };
        let next = dir.join(numbered);
        if !next.exists() {
            return next;
        }
    }
    let stamp = now_ms();
    let fallback = match ext {
        Some(e) => format!("{stem} ({stamp}).{e}"),
        None => format!("{stem} ({stamp})"),
    };
    dir.join(fallback)
}

fn ascii_fallback_filename(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| {
            if c.is_ascii()
                && !c.is_ascii_control()
                && !matches!(c, '"' | '\\' | ';' | '/')
            {
                c
            } else {
                '_'
            }
        })
        .collect();
    if s.trim().is_empty() {
        "file.bin".to_string()
    } else {
        s
    }
}

fn wake_listener(port: u16) {
    if port == 0 {
        return;
    }
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let _ = TcpStream::connect_timeout(&addr, Duration::from_millis(250));
}

fn stop_inner(inner: &mut DropInner, ttl_cv: &Condvar) -> bool {
    let was_running = inner.running;
    let port = inner.port;
    let stop_flag = inner.stop_flag.take();
    inner.running = false;
    inner.expires_at_ms = 0;
    inner.session_gen = inner.session_gen.wrapping_add(1);
    if let Some(flag) = stop_flag {
        flag.store(true, Ordering::SeqCst);
    }
    ttl_cv.notify_all();
    if was_running && port > 0 {
        wake_listener(port);
    }
    was_running
}

fn touch_session(inner: &Arc<Mutex<DropInner>>, ttl_cv: &Condvar, session_gen: u64) {
    if let Ok(mut guard) = inner.lock()
        && guard.running
        && guard.session_gen == session_gen
    {
        guard.expires_at_ms = now_ms() + AUTO_STOP_MS;
        ttl_cv.notify_all();
    }
}

fn read_http_head(reader: &mut BufReader<TcpStream>) -> Result<Option<(String, String, Vec<(String, String)>)>, ()> {
    let mut request_line = String::new();
    let n = reader.read_line(&mut request_line).map_err(|_| ())?;
    if n == 0 {
        return Ok(None);
    }
    let trimmed = request_line.trim_end_matches(['\r', '\n']);
    let mut parts = trimmed.split_whitespace();
    let method = parts.next().ok_or(())?.to_ascii_uppercase();
    let target = parts.next().ok_or(())?.to_string();

    let mut headers = Vec::new();
    let mut total_bytes = request_line.len();
    loop {
        let mut line = String::new();
        let bytes = reader.read_line(&mut line).map_err(|_| ())?;
        if bytes == 0 {
            break;
        }
        total_bytes += bytes;
        if total_bytes > MAX_HEADER_BYTES {
            return Err(());
        }
        let h = line.trim_end_matches(['\r', '\n']);
        if h.is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            headers.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
        }
    }
    Ok(Some((method, target, headers)))
}

fn get_header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn send_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == key
        {
            return Some(v);
        }
    }
    None
}

fn handle_client(
    stream: TcpStream,
    app: AppHandle,
    inner: Arc<Mutex<DropInner>>,
    ttl_cv: Arc<Condvar>,
    expected_token: String,
    session_gen: u64,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(60)));

    let mut reader = BufReader::with_capacity(64 * 1024, stream);
    let head = match read_http_head(&mut reader) {
        Ok(Some(h)) => h,
        _ => return,
    };
    let (method, target, headers) = head;
    let (path, query) = target.split_once('?').unwrap_or((target.as_str(), ""));

    let prefix = format!("/s/{expected_token}");
    let subpath = if path == prefix {
        ""
    } else if let Some(rest) = path.strip_prefix(&format!("{prefix}/")) {
        rest
    } else {
        let mut s = reader.into_inner();
        send_response(&mut s, "403 Forbidden", "text/plain; charset=utf-8", b"Forbidden");
        return;
    };

    touch_session(&inner, &ttl_cv, session_gen);

    if method == "GET" && (subpath.is_empty() || subpath == "index.html") {
        let html = build_mobile_page_html(&expected_token);
        let mut s = reader.into_inner();
        send_response(
            &mut s,
            "200 OK",
            "text/html; charset=utf-8",
            html.as_bytes(),
        );
        return;
    }

    if method == "GET" && subpath == "manifest" {
        let json = match inner.lock() {
            Ok(guard) => {
                let manifest = ManifestResponse {
                    shared_text: guard.shared_text.clone(),
                    shared_files: guard
                        .shared_files
                        .iter()
                        .map(|f| ManifestFile {
                            id: f.id.clone(),
                            name: f.name.clone(),
                            size_bytes: f.size_bytes,
                        })
                        .collect(),
                };
                serde_json::to_vec(&manifest).unwrap_or_else(|_| b"{}".to_vec())
            }
            Err(_) => b"{}".to_vec(),
        };
        let mut s = reader.into_inner();
        send_response(&mut s, "200 OK", "application/json; charset=utf-8", &json);
        return;
    }

    if method == "GET"
        && let Some(file_id) = subpath.strip_prefix("file/")
    {
        let entry = inner
            .lock()
            .ok()
            .and_then(|g| g.shared_files.iter().find(|f| f.id == file_id).cloned());
        let Some(entry) = entry else {
            let mut s = reader.into_inner();
            send_response(&mut s, "404 Not Found", "text/plain; charset=utf-8", b"Not found");
            return;
        };
        let Ok(mut file) = File::open(&entry.path) else {
            let mut s = reader.into_inner();
            send_response(&mut s, "404 Not Found", "text/plain; charset=utf-8", b"File unavailable");
            return;
        };
        let size = file.metadata().map(|m| m.len()).unwrap_or(entry.size_bytes);
        let safe_name = sanitize_filename(&entry.name);
        let ascii_name = ascii_fallback_filename(&safe_name);
        let utf8_name = percent_encode_rfc5987(&safe_name);

        let mut s = reader.into_inner();
        let header = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {size}\r\nContent-Disposition: attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{utf8_name}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n"
        );
        if s.write_all(header.as_bytes()).is_ok() {
            let _ = std::io::copy(&mut file, &mut s);
            let _ = s.flush();
        }
        return;
    }

    if method == "POST" && subpath == "upload" {
        let Some(len_str) = get_header(&headers, "content-length") else {
            let mut s = reader.into_inner();
            send_response(&mut s, "411 Length Required", "text/plain; charset=utf-8", b"Missing Content-Length");
            return;
        };
        let Ok(content_length) = len_str.parse::<u64>() else {
            let mut s = reader.into_inner();
            send_response(&mut s, "400 Bad Request", "text/plain; charset=utf-8", b"Invalid Content-Length");
            return;
        };
        if content_length > MAX_UPLOAD_BYTES {
            let mut s = reader.into_inner();
            send_response(&mut s, "413 Payload Too Large", "text/plain; charset=utf-8", b"File exceeds 2 GB limit");
            return;
        }
        if let Some(expect) = get_header(&headers, "expect")
            && expect.eq_ignore_ascii_case("100-continue")
        {
            let _ = reader.get_mut().write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
            let _ = reader.get_mut().flush();
        }

        let raw_name = query_param(query, "name")
            .map(percent_decode)
            .unwrap_or_else(|| "file.bin".to_string());
        let configured_dir = match inner.lock() {
            Ok(g) => g.save_dir.clone(),
            Err(_) => {
                let mut s = reader.into_inner();
                send_response(&mut s, "500 Internal Server Error", "text/plain; charset=utf-8", b"State error");
                return;
            }
        };
        let save_dir = match ensure_save_dir(&app, configured_dir.as_deref()) {
            Ok(dir) => dir,
            Err(e) => {
                let mut s = reader.into_inner();
                send_response(
                    &mut s,
                    "500 Internal Server Error",
                    "text/plain; charset=utf-8",
                    format!("Cannot create folder: {e}").as_bytes(),
                );
                return;
            }
        };

        let dest_path = unique_path_in_dir(&save_dir, &raw_name);
        let saved_name = dest_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "file.bin".to_string());

        let mut out_file = match File::create(&dest_path) {
            Ok(f) => f,
            Err(e) => {
                let mut s = reader.into_inner();
                send_response(
                    &mut s,
                    "500 Internal Server Error",
                    "text/plain; charset=utf-8",
                    format!("Cannot create file: {e}").as_bytes(),
                );
                return;
            }
        };

        let mut body_reader = (&mut reader).take(content_length);
        let copied = std::io::copy(&mut body_reader, &mut out_file);
        let _ = out_file.flush();
        drop(out_file);

        let Ok(written) = copied else {
            let _ = fs::remove_file(&dest_path);
            let mut s = reader.into_inner();
            send_response(&mut s, "400 Bad Request", "text/plain; charset=utf-8", b"Upload interrupted");
            return;
        };
        if written != content_length {
            let _ = fs::remove_file(&dest_path);
            let mut s = reader.into_inner();
            send_response(&mut s, "400 Bad Request", "text/plain; charset=utf-8", b"Incomplete upload");
            return;
        }

        let item = ReceivedDropItem {
            id: next_item_id("rx-file"),
            kind: "file".to_string(),
            name: saved_name.clone(),
            path: Some(dest_path.to_string_lossy().into_owned()),
            text: None,
            size_bytes: written,
            received_at_ms: now_ms(),
        };
        if let Ok(mut g) = inner.lock() {
            g.received_items.insert(0, item.clone());
            g.received_items.truncate(MAX_RECEIVED_ITEMS);
        }
        touch_session(&inner, &ttl_cv, session_gen);
        let _ = app.emit("drop-studio-received", &item);
        crate::island::push_drop_received_toast(&app, true, saved_name);

        let resp = serde_json::to_vec(&item).unwrap_or_else(|_| b"{}".to_vec());
        let mut s = reader.into_inner();
        send_response(&mut s, "200 OK", "application/json; charset=utf-8", &resp);
        return;
    }

    if method == "POST" && subpath == "text" {
        let Some(len_str) = get_header(&headers, "content-length") else {
            let mut s = reader.into_inner();
            send_response(&mut s, "411 Length Required", "text/plain; charset=utf-8", b"Missing Content-Length");
            return;
        };
        let Ok(content_length) = len_str.parse::<usize>() else {
            let mut s = reader.into_inner();
            send_response(&mut s, "400 Bad Request", "text/plain; charset=utf-8", b"Invalid Content-Length");
            return;
        };
        if content_length > MAX_TEXT_BYTES {
            let mut s = reader.into_inner();
            send_response(&mut s, "413 Payload Too Large", "text/plain; charset=utf-8", b"Text exceeds 64 KB limit");
            return;
        }
        let mut buf = vec![0u8; content_length];
        if reader.read_exact(&mut buf).is_err() {
            let mut s = reader.into_inner();
            send_response(&mut s, "400 Bad Request", "text/plain; charset=utf-8", b"Incomplete body");
            return;
        }
        let Ok(text) = String::from_utf8(buf) else {
            let mut s = reader.into_inner();
            send_response(&mut s, "400 Bad Request", "text/plain; charset=utf-8", b"Invalid UTF-8");
            return;
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            let mut s = reader.into_inner();
            send_response(&mut s, "400 Bad Request", "text/plain; charset=utf-8", b"Empty text");
            return;
        }

        let preview: String = trimmed.chars().take(64).collect();
        let item = ReceivedDropItem {
            id: next_item_id("rx-text"),
            kind: "text".to_string(),
            name: preview.clone(),
            path: None,
            text: Some(trimmed.to_string()),
            size_bytes: trimmed.len() as u64,
            received_at_ms: now_ms(),
        };
        if let Ok(mut g) = inner.lock() {
            g.received_items.insert(0, item.clone());
            g.received_items.truncate(MAX_RECEIVED_ITEMS);
        }
        touch_session(&inner, &ttl_cv, session_gen);
        let _ = app.emit("drop-studio-received", &item);
        crate::island::push_drop_received_toast(&app, false, preview);

        let resp = serde_json::to_vec(&item).unwrap_or_else(|_| b"{}".to_vec());
        let mut s = reader.into_inner();
        send_response(&mut s, "200 OK", "application/json; charset=utf-8", &resp);
        return;
    }

    let mut s = reader.into_inner();
    send_response(&mut s, "404 Not Found", "text/plain; charset=utf-8", b"Not found");
}

fn build_mobile_page_html(token: &str) -> String {
    let base = format!("/s/{token}");
    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Slate Drop</title>
<style>
*{{box-sizing:border-box;margin:0;padding:0}}
body{{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0c0d11;color:#f3f4f6;padding:18px 16px 36px;max-width:560px;margin:0 auto;line-height:1.45}}
header{{display:flex;align-items:center;justify-content:space-between;margin-bottom:18px}}
.brand{{display:flex;align-items:center;gap:10px;font-size:20px;font-weight:700;letter-spacing:-.02em}}
.dot{{width:10px;height:10px;border-radius:50%;background:#34d399;box-shadow:0 0 10px rgba(52,211,153,.7)}}
.card{{background:#151821;border:1px solid rgba(255,255,255,.09);border-radius:16px;padding:16px;margin-bottom:14px}}
h2{{font-size:15px;font-weight:600;color:#e5e7eb;margin-bottom:12px}}
.drop-btn{{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;width:100%;min-height:92px;border-radius:14px;border:1.5px dashed rgba(99,102,241,.55);background:rgba(99,102,241,.1);color:#e0e7ff;font-size:16px;font-weight:600;cursor:pointer;text-align:center;padding:16px}}
.drop-btn small{{font-size:12px;font-weight:400;color:#9ca3af}}
input[type=file]{{display:none}}
textarea{{width:100%;min-height:76px;border-radius:12px;border:1px solid rgba(255,255,255,.12);background:#0f1118;color:#f3f4f6;padding:12px;font-size:15px;font-family:inherit;resize:vertical;outline:none;margin-top:12px}}
textarea:focus{{border-color:#6366f1}}
.btn{{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:44px;padding:0 16px;border-radius:12px;border:none;background:#6366f1;color:#fff;font-size:15px;font-weight:600;cursor:pointer;text-decoration:none}}
.btn.full{{width:100%;margin-top:10px}}
.btn.ghost{{background:rgba(255,255,255,.08);color:#e5e7eb;min-height:36px;font-size:13px;padding:0 12px}}
.uploads{{display:flex;flex-direction:column;gap:8px;margin-top:12px}}
.up-row{{background:#0f1118;border:1px solid rgba(255,255,255,.08);border-radius:10px;padding:10px 12px}}
.up-top{{display:flex;justify-content:space-between;gap:8px;font-size:13px;margin-bottom:6px}}
.up-name{{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}}
.bar{{height:6px;border-radius:999px;background:rgba(255,255,255,.08);overflow:hidden}}
.bar>i{{display:block;height:100%;width:0;background:#6366f1;transition:width .1s linear}}
.bar.ok>i{{background:#34d399}}
.bar.err>i{{background:#f87171}}
.status{{font-size:13px;color:#34d399;margin-top:8px;min-height:18px}}
.shared-text{{background:#0f1118;border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:12px;font-size:14px;white-space:pre-wrap;word-break:break-word;margin-bottom:10px}}
.file-row{{display:flex;align-items:center;justify-content:space-between;gap:10px;background:#0f1118;border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:10px 12px;margin-top:8px}}
.file-meta{{min-width:0;flex:1}}
.file-name{{font-size:14px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}}
.file-size{{font-size:12px;color:#9ca3af}}
.empty{{font-size:13px;color:#9ca3af}}
.row-head{{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}}
.row-head h2{{margin-bottom:0}}
</style>
</head>
<body>
<header>
  <div class="brand"><span class="dot"></span><span>Slate Drop</span></div>
  <button class="btn ghost" id="refresh-btn" type="button"></button>
</header>
<section class="card">
  <h2 id="send-title"></h2>
  <label class="drop-btn" for="file-input">
    <span id="pick-label"></span>
    <small id="pick-hint"></small>
  </label>
  <input id="file-input" type="file" multiple>
  <div id="uploads" class="uploads"></div>
  <textarea id="text-input"></textarea>
  <button id="send-text-btn" class="btn full" type="button"></button>
  <div id="send-status" class="status"></div>
</section>
<section class="card">
  <div class="row-head">
    <h2 id="get-title"></h2>
  </div>
  <div id="shared-text-wrap" hidden>
    <div id="shared-text" class="shared-text"></div>
    <button id="copy-text-btn" class="btn ghost" type="button"></button>
  </div>
  <div id="shared-files"></div>
</section>
<script>
(function(){{
  var BASE={base:?};
  var nav=(navigator.language||'en').toLowerCase();
  var lang=nav.indexOf('uk')===0?'uk':(nav.indexOf('ru')===0?'ru':'en');
  var I={{
    en:{{send:'Send to PC',pick:'Choose files',hint:'Photos, videos, documents (multiple)',ph:'Send text or link to PC...',sendText:'Send text',get:'From PC',copy:'Copy',copied:'Copied!',dl:'Download',refresh:'Refresh',none:'Nothing shared from PC yet',sent:'Sent to PC',err:'Upload error'}},
    uk:{{send:'Надіслати на ПК',pick:'Вибрати файли',hint:'Фото, відео, документи (можна кілька)',ph:'Надіслати текст або посилання на ПК...',sendText:'Надіслати текст',get:'Забрати з ПК',copy:'Копіювати',copied:'Скопійовано!',dl:'Завантажити',refresh:'Оновити',none:'З ПК поки нічого не передано',sent:'Надіслано на ПК',err:'Помилка передачі'}},
    ru:{{send:'Отправить на ПК',pick:'Выбрать файлы',hint:'Фото, видео, документы (можно несколько)',ph:'Отправить текст или ссылку на ПК...',sendText:'Отправить текст',get:'Забрать с ПК',copy:'Копировать',copied:'Скопировано!',dl:'Скачать',refresh:'Обновить',none:'С ПК пока ничего не передано',sent:'Отправлено на ПК',err:'Ошибка передачи'}}
  }}[lang];
  var $=function(id){{return document.getElementById(id);}};
  $('send-title').textContent=I.send;
  $('pick-label').textContent=I.pick;
  $('pick-hint').textContent=I.hint;
  $('text-input').placeholder=I.ph;
  $('send-text-btn').textContent=I.sendText;
  $('get-title').textContent=I.get;
  $('copy-text-btn').textContent=I.copy;
  $('refresh-btn').textContent=I.refresh;

  function fmtSize(b){{
    if(b<1024)return b+' B';
    if(b<1048576)return (b/1024).toFixed(1)+' KB';
    if(b<1073741824)return (b/1048576).toFixed(1)+' MB';
    return (b/1073741824).toFixed(2)+' GB';
  }}
  function setStatus(msg,err){{
    var el=$('send-status');
    el.textContent=msg||'';
    el.style.color=err?'#f87171':'#34d399';
  }}
  function uploadFile(file){{
    var row=document.createElement('div');row.className='up-row';
    var top=document.createElement('div');top.className='up-top';
    var nm=document.createElement('span');nm.className='up-name';nm.textContent=file.name;
    var pct=document.createElement('span');pct.textContent='0%';
    top.appendChild(nm);top.appendChild(pct);
    var bar=document.createElement('div');bar.className='bar';
    var fill=document.createElement('i');bar.appendChild(fill);
    row.appendChild(top);row.appendChild(bar);
    $('uploads').prepend(row);
    var xhr=new XMLHttpRequest();
    xhr.open('POST',BASE+'/upload?name='+encodeURIComponent(file.name),true);
    xhr.upload.onprogress=function(e){{
      if(e.lengthComputable){{var p=Math.round((e.loaded/e.total)*100);pct.textContent=p+'%';fill.style.width=p+'%';}}
    }};
    xhr.onload=function(){{
      if(xhr.status>=200&&xhr.status<300){{pct.textContent='100%';fill.style.width='100%';bar.className='bar ok';setStatus(I.sent);}}
      else{{pct.textContent='!';bar.className='bar err';setStatus(I.err+' ('+xhr.status+')',true);}}
    }};
    xhr.onerror=function(){{pct.textContent='!';bar.className='bar err';setStatus(I.err,true);}};
    xhr.send(file);
  }}
  $('file-input').addEventListener('change',function(e){{
    var files=Array.prototype.slice.call(e.target.files||[]);
    files.forEach(uploadFile);
    e.target.value='';
  }});
  $('send-text-btn').addEventListener('click',function(){{
    var val=($('text-input').value||'').trim();
    if(!val)return;
    var xhr=new XMLHttpRequest();
    xhr.open('POST',BASE+'/text',true);
    xhr.setRequestHeader('Content-Type','text/plain; charset=utf-8');
    xhr.onload=function(){{
      if(xhr.status>=200&&xhr.status<300){{$('text-input').value='';setStatus(I.sent);}}
      else{{setStatus(I.err+' ('+xhr.status+')',true);}}
    }};
    xhr.onerror=function(){{setStatus(I.err,true);}};
    xhr.send(val);
  }});
  function copyText(txt){{
    if(navigator.clipboard&&navigator.clipboard.writeText){{
      navigator.clipboard.writeText(txt).then(function(){{setStatus(I.copied);}}).catch(function(){{fallbackCopy(txt);}});
    }}else{{fallbackCopy(txt);}}
  }}
  function fallbackCopy(txt){{
    var ta=document.createElement('textarea');ta.value=txt;ta.style.position='fixed';ta.style.opacity='0';
    document.body.appendChild(ta);ta.select();try{{document.execCommand('copy');setStatus(I.copied);}}catch(e){{}}document.body.removeChild(ta);
  }}
  $('copy-text-btn').addEventListener('click',function(){{copyText($('shared-text').textContent||'');}});
  function loadManifest(){{
    fetch(BASE+'/manifest',{{cache:'no-store'}}).then(function(r){{return r.json();}}).then(function(m){{
      var st=(m&&m.sharedText)||'';
      $('shared-text-wrap').hidden=!st;
      $('shared-text').textContent=st;
      var list=$('shared-files');list.innerHTML='';
      var files=(m&&m.sharedFiles)||[];
      if(!st&&!files.length){{var em=document.createElement('div');em.className='empty';em.textContent=I.none;list.appendChild(em);return;}}
      files.forEach(function(f){{
        var row=document.createElement('div');row.className='file-row';
        var meta=document.createElement('div');meta.className='file-meta';
        var nm=document.createElement('div');nm.className='file-name';nm.textContent=f.name;
        var sz=document.createElement('div');sz.className='file-size';sz.textContent=fmtSize(f.sizeBytes||0);
        meta.appendChild(nm);meta.appendChild(sz);
        var a=document.createElement('a');a.className='btn ghost';a.href=BASE+'/file/'+encodeURIComponent(f.id);a.textContent=I.dl;
        row.appendChild(meta);row.appendChild(a);list.appendChild(row);
      }});
    }}).catch(function(){{}});
  }}
  $('refresh-btn').addEventListener('click',loadManifest);
  document.addEventListener('visibilitychange',function(){{if(!document.hidden)loadManifest();}});
  loadManifest();
}})();
</script>
</body>
</html>"#
    )
}

#[tauri::command]
pub async fn drop_server_start(
    app: AppHandle,
    state: State<'_, DropServerState>,
    save_dir: Option<String>,
) -> Result<DropStatusPayload, String> {
    let listener = TcpListener::bind("0.0.0.0:0")
        .map_err(|e| format!("Failed to start local server: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read bound port: {e}"))?
        .port();

    let (lan_ip, loopback_warning) = detect_local_ipv4();
    let token = generate_session_token();
    let url = format!("http://{lan_ip}:{port}/s/{token}");
    let qr_svg = generate_qr_svg_inner(&url)?;

    let stop_flag = Arc::new(AtomicBool::new(false));
    let inner = state.inner.clone();
    let ttl_cv = state.ttl_cv.clone();

    let (session_gen, payload) = {
        let mut guard = inner.lock().map_err(|_| "Drop server lock poisoned")?;
        stop_inner(&mut guard, &ttl_cv);

        if let Some(dir_str) = save_dir {
            let trimmed = dir_str.trim();
            if !trimmed.is_empty() {
                guard.save_dir = Some(PathBuf::from(trimmed));
            }
        }
        let configured = guard.save_dir.clone();
        let _ = ensure_save_dir(&app, configured.as_deref());

        guard.running = true;
        guard.port = port;
        guard.token = token.clone();
        guard.url = url.clone();
        guard.lan_ip = lan_ip;
        guard.loopback_warning = loopback_warning;
        guard.expires_at_ms = now_ms() + AUTO_STOP_MS;
        guard.qr_svg = qr_svg;
        guard.stop_flag = Some(stop_flag.clone());
        let sess_gen = guard.session_gen;
        (sess_gen, build_status(&app, &mut guard))
    };

    let accept_app = app.clone();
    let accept_inner = inner.clone();
    let accept_cv = ttl_cv.clone();
    let accept_flag = stop_flag.clone();
    let accept_token = token.clone();

    thread::Builder::new()
        .name("slate-drop-http".to_string())
        .spawn(move || {
            for incoming in listener.incoming() {
                if accept_flag.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = incoming else {
                    if accept_flag.load(Ordering::SeqCst) {
                        break;
                    }
                    continue;
                };
                if accept_flag.load(Ordering::SeqCst) {
                    let _ = stream.shutdown(Shutdown::Both);
                    break;
                }
                if ACTIVE_CONNS.load(Ordering::Relaxed) >= MAX_CONCURRENT_CONNS {
                    let mut s = stream;
                    send_response(
                        &mut s,
                        "503 Service Unavailable",
                        "text/plain; charset=utf-8",
                        b"Server busy",
                    );
                    continue;
                }
                ACTIVE_CONNS.fetch_add(1, Ordering::Relaxed);
                let h_app = accept_app.clone();
                let h_inner = accept_inner.clone();
                let h_cv = accept_cv.clone();
                let h_tok = accept_token.clone();
                let _ = thread::Builder::new()
                    .name("slate-drop-conn".to_string())
                    .spawn(move || {
                        handle_client(stream, h_app, h_inner, h_cv, h_tok, session_gen);
                        ACTIVE_CONNS.fetch_sub(1, Ordering::Relaxed);
                    });
            }
            drop(listener);
        })
        .map_err(|e| format!("Failed to spawn server thread: {e}"))?;

    let ttl_app = app.clone();
    let ttl_inner = inner.clone();
    let ttl_cond = ttl_cv.clone();
    let _ = thread::Builder::new()
        .name("slate-drop-ttl".to_string())
        .spawn(move || {
            let Ok(mut guard) = ttl_inner.lock() else {
                return;
            };
            while guard.running && guard.session_gen == session_gen {
                let now = now_ms();
                if now >= guard.expires_at_ms {
                    stop_inner(&mut guard, &ttl_cond);
                    let status = build_status(&ttl_app, &mut guard);
                    drop(guard);
                    let _ = ttl_app.emit("drop-studio-status", status);
                    return;
                }
                let wait = Duration::from_millis(guard.expires_at_ms - now);
                guard = match ttl_cond.wait_timeout(guard, wait) {
                    Ok((g, _)) => g,
                    Err(_) => return,
                };
            }
        });

    let _ = app.emit("drop-studio-status", &payload);
    Ok(payload)
}

#[tauri::command]
pub async fn drop_server_stop(
    app: AppHandle,
    state: State<'_, DropServerState>,
) -> Result<DropStatusPayload, String> {
    let payload = {
        let mut guard = state.inner.lock().map_err(|_| "Drop server lock poisoned")?;
        stop_inner(&mut guard, &state.ttl_cv);
        build_status(&app, &mut guard)
    };
    let _ = app.emit("drop-studio-status", &payload);
    Ok(payload)
}

#[tauri::command]
pub fn drop_server_status(
    app: AppHandle,
    state: State<'_, DropServerState>,
) -> Result<DropStatusPayload, String> {
    let mut guard = state.inner.lock().map_err(|_| "Drop server lock poisoned")?;
    Ok(build_status(&app, &mut guard))
}

#[tauri::command]
pub async fn drop_share_files(
    app: AppHandle,
    state: State<'_, DropServerState>,
    paths: Vec<String>,
) -> Result<DropStatusPayload, String> {
    let mut added = Vec::new();
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let p = PathBuf::from(trimmed);
        let Ok(meta) = fs::metadata(&p) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let name = p
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "file.bin".to_string());
        added.push(SharedFileEntry {
            id: next_item_id("sh"),
            name,
            path: p.to_string_lossy().into_owned(),
            size_bytes: meta.len(),
        });
    }

    let payload = {
        let mut guard = state.inner.lock().map_err(|_| "Drop server lock poisoned")?;
        for entry in added {
            if !guard.shared_files.iter().any(|f| f.path == entry.path) {
                guard.shared_files.push(entry);
            }
        }
        build_status(&app, &mut guard)
    };
    let _ = app.emit("drop-studio-status", &payload);
    Ok(payload)
}

#[tauri::command]
pub fn drop_remove_shared_file(
    app: AppHandle,
    state: State<'_, DropServerState>,
    id: String,
) -> Result<DropStatusPayload, String> {
    let payload = {
        let mut guard = state.inner.lock().map_err(|_| "Drop server lock poisoned")?;
        guard.shared_files.retain(|f| f.id != id);
        build_status(&app, &mut guard)
    };
    let _ = app.emit("drop-studio-status", &payload);
    Ok(payload)
}

#[tauri::command]
pub fn drop_set_shared_text(
    app: AppHandle,
    state: State<'_, DropServerState>,
    text: String,
) -> Result<DropStatusPayload, String> {
    let payload = {
        let mut guard = state.inner.lock().map_err(|_| "Drop server lock poisoned")?;
        let trimmed = text.trim();
        guard.shared_text = trimmed.chars().take(16_384).collect();
        build_status(&app, &mut guard)
    };
    let _ = app.emit("drop-studio-status", &payload);
    Ok(payload)
}

#[tauri::command]
pub async fn drop_pick_files(app: AppHandle) -> Result<Vec<String>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let title = match lang.as_str() {
        "en" => "Choose files to share",
        "uk" => "Вибрати файли для передачі",
        _ => "Выбрать файлы для передачи",
    };
    let parent_win = app.get_webview_window("main");
    crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(
            rfd::FileDialog::new().set_title(title),
            parent_win.as_ref(),
        )
        .pick_files()
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
    })
    .await
}

#[tauri::command]
pub async fn drop_pick_save_dir(
    app: AppHandle,
    state: State<'_, DropServerState>,
) -> Result<Option<DropStatusPayload>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let title = match lang.as_str() {
        "en" => "Choose folder for received files",
        "uk" => "Вибрати папку для отриманих файлів",
        _ => "Выбрать папку для полученных файлов",
    };
    let parent_win = app.get_webview_window("main");
    let picked = crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(
            rfd::FileDialog::new().set_title(title),
            parent_win.as_ref(),
        )
        .pick_folder()
    })
    .await?;

    let Some(dir) = picked else {
        return Ok(None);
    };
    let _ = fs::create_dir_all(&dir);
    let payload = {
        let mut guard = state.inner.lock().map_err(|_| "Drop server lock poisoned")?;
        guard.save_dir = Some(dir);
        build_status(&app, &mut guard)
    };
    let _ = app.emit("drop-studio-status", &payload);
    Ok(Some(payload))
}

#[tauri::command]
pub fn drop_set_save_dir(
    app: AppHandle,
    state: State<'_, DropServerState>,
    save_dir: Option<String>,
) -> Result<DropStatusPayload, String> {
    let normalized = save_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let payload = {
        let mut guard = state.inner.lock().map_err(|_| "Drop server lock poisoned")?;
        guard.save_dir = normalized;
        build_status(&app, &mut guard)
    };
    let _ = app.emit("drop-studio-status", &payload);
    Ok(payload)
}

#[tauri::command]
pub async fn drop_open_save_dir(
    app: AppHandle,
    state: State<'_, DropServerState>,
) -> Result<(), String> {
    let configured = {
        let guard = state.inner.lock().map_err(|_| "Drop server lock poisoned")?;
        guard.save_dir.clone()
    };
    let dir = ensure_save_dir(&app, configured.as_deref())?;
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("Failed to open folder: {e}"))?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = dir;
    }
    Ok(())
}

pub fn shutdown_drop_server(app: &AppHandle) {
    if let Some(state) = app.try_state::<DropServerState>()
        && let Ok(mut guard) = state.inner.lock()
    {
        stop_inner(&mut guard, &state.ttl_cv);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_filename() {
        assert_eq!(sanitize_filename("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_filename(r"C:\foo\bar\photo.png"), "photo.png");
        assert_eq!(sanitize_filename(r"bad<>:name|?*.jpg"), "bad___name___.jpg");
        assert_eq!(sanitize_filename(""), "file.bin");
        assert_eq!(sanitize_filename("..."), "file.bin");
        assert_eq!(sanitize_filename("CON.txt"), "_CON.txt");
    }

    #[test]
    fn test_unique_path_in_dir() {
        let dir = std::env::temp_dir().join(format!("slate-drop-test-{}", now_ms()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");

        let p0 = unique_path_in_dir(&dir, "photo.jpg");
        assert_eq!(p0.file_name().unwrap(), "photo.jpg");
        fs::write(&p0, b"a").expect("write p0");

        let p1 = unique_path_in_dir(&dir, "photo.jpg");
        assert_eq!(p1.file_name().unwrap(), "photo (1).jpg");
        fs::write(&p1, b"b").expect("write p1");

        let p2 = unique_path_in_dir(&dir, "photo.jpg");
        assert_eq!(p2.file_name().unwrap(), "photo (2).jpg");

        let q0 = unique_path_in_dir(&dir, "README");
        assert_eq!(q0.file_name().unwrap(), "README");
        fs::write(&q0, b"r").expect("write q0");
        let q1 = unique_path_in_dir(&dir, "README");
        assert_eq!(q1.file_name().unwrap(), "README (1)");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_generate_qr_svg() {
        let url_svg = generate_qr_svg_inner("https://example.com/slate").expect("url qr");
        assert!(url_svg.starts_with("<svg "));
        assert!(url_svg.contains("viewBox="));
        assert!(url_svg.ends_with("</svg>"));

        let cyr_svg =
            generate_qr_svg_inner("Привет из Slate Drop — тест QR").expect("cyrillic qr");
        assert!(cyr_svg.starts_with("<svg "));
        assert!(cyr_svg.contains("<path"));

        assert!(generate_qr_svg_inner("   ").is_err());
        let too_big = "x".repeat(MAX_QR_BYTES + 1);
        assert!(generate_qr_svg_inner(&too_big).is_err());
    }

    #[test]
    fn test_percent_decode() {
        assert_eq!(
            percent_decode("%D0%A4%D0%BE%D1%82%D0%BE%201.jpg"),
            "Фото 1.jpg"
        );
        assert_eq!(percent_decode("a+b%2Bc.txt"), "a+b+c.txt");
    }
}
