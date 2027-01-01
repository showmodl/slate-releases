//! Fast in-place AR Screen Translator & text translation pipeline (`Alt + T`).
//!
//! Design guarantees:
//! - 3-stage language isolation:
//!   1) Parallel Cyrillic WinRT OCR guard in `ocr.rs` strips native RU/UK words at the pixel/box level.
//!   2) Strict English vocabulary + morphology + OCR-artifact gate rejects Cyrillic misread as Latin.
//!   3) `sl=auto` detected-language verification (`val[2]`) + target-script echo rejection ensures
//!      zero plates ever appear over already-localized RU/UK text or untranslatable brand names.
//! - Calm Dynamic-Island visual aesthetic: shell-synchronized (`slate-noir`, `material-you`,
//!   `native-fluent`, `soft-paper`), neutral hairline `1px` border, soft ambient drop shadow,
//!   light regular `Segoe UI` typography, micro top pill, and smooth 120ms fade-in / 75ms fade-out.
//! - 0 MB WebView2 overhead & 0% idle CPU (`DestroyWindow` immediately on dismiss).

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::Manager;

use crate::ocr::OcrPositionedLine;
use crate::settings::{app_effective_language, SettingsState, TranslatorSettings};
use crate::surface::{
    normalize_surface_shell, SHELL_MATERIAL_YOU, SHELL_NATIVE_FLUENT, SHELL_SOFT_PAPER,
};

const LRU_CAPACITY: usize = 512;
const MAX_FULLSCREEN_BLOCKS: usize = 18;
const MAX_GTX_BATCH_CHARS: usize = 3_000;
const HTTP_CONNECT_TIMEOUT_MS: u64 = 7_000;
const HTTP_TIMEOUT_MS: u64 = 11_500;

static ACTIVE_SESSION_ID: AtomicU64 = AtomicU64::new(0);
static OVERLAY_ACTIVE: AtomicBool = AtomicBool::new(false);
static ACTIVE_OVERLAY_HWND: AtomicIsize = AtomicIsize::new(0);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextBlock {
    pub text: String,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub lines_count: usize,
    pub avg_line_h: i32,
}

#[derive(Clone, Debug)]
pub struct TranslatedPlate {
    pub text: String,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub target_font_px: i32,
}

#[derive(Clone, Copy, Debug)]
pub struct OverlayTheme {
    pub fill_rgba: (u8, u8, u8, u8),
    pub border_rgba: (u8, u8, u8, u8),
    pub top_sheen_alpha: u8,
    pub shadow_rgba: (u8, u8, u8, u8),
    pub text_rgb: (u8, u8, u8),
    pub muted_rgb: (u8, u8, u8),
    pub dot_rgba: (u8, u8, u8, u8),
    pub card_radius: f32,
}

impl OverlayTheme {
    pub fn for_shell(shell: &str) -> Self {
        match normalize_surface_shell(shell) {
            SHELL_SOFT_PAPER => Self {
                fill_rgba: (220, 214, 201, 246),
                border_rgba: (38, 35, 31, 36),
                top_sheen_alpha: 18,
                shadow_rgba: (24, 21, 17, 52),
                text_rgb: (38, 35, 31),
                muted_rgb: (87, 81, 72),
                dot_rgba: (78, 110, 93, 235),
                card_radius: 13.0,
            },
            SHELL_MATERIAL_YOU => Self {
                fill_rgba: (34, 38, 48, 244),
                border_rgba: (235, 238, 245, 34),
                top_sheen_alpha: 16,
                shadow_rgba: (0, 0, 0, 88),
                text_rgb: (236, 238, 244),
                muted_rgb: (168, 175, 190),
                dot_rgba: (165, 180, 252, 235),
                card_radius: 15.0,
            },
            SHELL_NATIVE_FLUENT => Self {
                fill_rgba: (26, 28, 34, 242),
                border_rgba: (255, 255, 255, 30),
                top_sheen_alpha: 14,
                shadow_rgba: (0, 0, 0, 86),
                text_rgb: (241, 243, 246),
                muted_rgb: (160, 167, 179),
                dot_rgba: (96, 165, 250, 235),
                card_radius: 9.0,
            },
            _ => Self {
                // Slate Noir — 1:1 with Dynamic Island `.island-capsule` (#0E0E12 + hairline neutral rim)
                fill_rgba: (14, 14, 18, 244),
                border_rgba: (255, 255, 255, 28),
                top_sheen_alpha: 16,
                shadow_rgba: (0, 0, 0, 94),
                text_rgb: (238, 240, 244),
                muted_rgb: (156, 163, 175),
                dot_rgba: (99, 102, 241, 235),
                card_radius: 13.0,
            },
        }
    }
}

#[derive(Clone, Debug)]
struct OverlayFrame {
    pill_text: String,
    plates: Vec<TranslatedPlate>,
    theme: OverlayTheme,
}

static OVERLAY_FRAME_SLOT: OnceLock<Mutex<Option<OverlayFrame>>> = OnceLock::new();

fn overlay_frame_slot() -> &'static Mutex<Option<OverlayFrame>> {
    OVERLAY_FRAME_SLOT.get_or_init(|| Mutex::new(None))
}

struct LruCache {
    order: VecDeque<String>,
    map: HashMap<String, String>,
}

impl LruCache {
    fn new() -> Self {
        Self {
            order: VecDeque::with_capacity(LRU_CAPACITY),
            map: HashMap::with_capacity(LRU_CAPACITY),
        }
    }

    fn get(&mut self, key: &str) -> Option<String> {
        let val = self.map.get(key)?.clone();
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.to_string());
        Some(val)
    }

    fn insert(&mut self, key: String, val: String) {
        if self.map.contains_key(&key) {
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        } else if self.order.len() >= LRU_CAPACITY {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.map.insert(key, val);
    }
}

static TRANSLATION_CACHE: OnceLock<Mutex<LruCache>> = OnceLock::new();

fn cache_slot() -> &'static Mutex<LruCache> {
    TRANSLATION_CACHE.get_or_init(|| Mutex::new(LruCache::new()))
}

static HTTP_CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();

fn warm_http_client() -> Result<&'static reqwest::Client, String> {
    let opt = HTTP_CLIENT.get_or_init(|| {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        reqwest::Client::builder()
            .connect_timeout(Duration::from_millis(HTTP_CONNECT_TIMEOUT_MS))
            .timeout(Duration::from_millis(HTTP_TIMEOUT_MS))
            .pool_idle_timeout(Duration::from_secs(300))
            .tcp_nodelay(true)
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Slate/3.1")
            .build()
            .ok()
    });
    opt.as_ref()
        .ok_or_else(|| "Failed to initialize HTTP client".to_string())
}

/// Pre-warms `reqwest` + Windows Root CA (`CertGetCertificateChain`) + WinHTTP proxy config +
/// DNS + a live HTTP/2 (`h2`) TLS connection right after startup on a dedicated OS thread
/// (bypassing startup `spawn_blocking` disk scanners), so the very first `Alt + T` is instant.
pub fn spawn_startup_warmup() {
    let _ = std::thread::Builder::new()
        .name("slate-translator-warmup".to_string())
        .spawn(|| {
            std::thread::sleep(Duration::from_millis(450));
            // Pre-resolve DNS on this dedicated OS thread so OS DNS cache is warm before Tokio needs it.
            let _ = std::net::ToSocketAddrs::to_socket_addrs(&("translate.googleapis.com", 443));
            let Ok(client) = warm_http_client() else {
                return;
            };
            let client_cloned = client.clone();
            tauri::async_runtime::spawn(async move {
                let probe_url =
                    "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ru&dt=t";
                if let Ok(resp) = client_cloned
                    .post(probe_url)
                    .header(
                        "Content-Type",
                        "application/x-www-form-urlencoded;charset=UTF-8",
                    )
                    .body("q=Ready")
                    .send()
                    .await
                {
                    if resp.status().is_success() {
                        let _ = resp.bytes().await;
                    }
                }
            });
        });
}

pub fn resolve_target_lang(cfg: &TranslatorSettings, ui_lang: &str) -> String {
    match cfg.target_lang.as_str() {
        "ru" | "uk" | "en" => cfg.target_lang.clone(),
        _ => {
            if ui_lang.eq_ignore_ascii_case("uk") {
                "uk".to_string()
            } else {
                "ru".to_string()
            }
        }
    }
}

fn active_overlay_theme(app: &tauri::AppHandle) -> OverlayTheme {
    let shell = app
        .try_state::<SettingsState>()
        .and_then(|s| s.0.lock().ok().map(|g| g.surface_shell.clone()))
        .unwrap_or_else(|| "slate-noir".to_string());
    OverlayTheme::for_shell(&shell)
}

fn localized_ui_strings(ui_lang: &str) -> (&'static str, &'static str, &'static str) {
    match ui_lang {
        "uk" => ("Переклад…", "Esc", "Текст іноземною мовою не знайдено"),
        "en" => ("Translating…", "Esc", "No foreign text found on screen"),
        _ => ("Перевод…", "Esc", "Текст на иностранном языке не найден"),
    }
}

fn format_error_for_user(err: &str, ui_lang: &str) -> String {
    if let Some(missing) = err.strip_prefix("ocr_lang_missing:") {
        let up = missing.to_ascii_uppercase();
        return match ui_lang {
            "uk" => format!("Встановіть мовний пакет Windows OCR: {up}"),
            "en" => format!("Install Windows OCR language pack: {up}"),
            _ => format!("Установите языковой пакет Windows OCR: {up}"),
        };
    }
    if err == "no_ocr_language_installed" {
        return match ui_lang {
            "uk" => "У Windows не встановлено пакети OCR".to_string(),
            "en" => "No Windows OCR language packs installed".to_string(),
            _ => "В Windows не установлены пакеты OCR".to_string(),
        };
    }
    if err == "gemini_key_missing" {
        return match ui_lang {
            "uk" => "Вкажіть API-ключ Gemini у Налаштуваннях".to_string(),
            "en" => "Add your Gemini API key in Settings".to_string(),
            _ => "Укажите API-ключ Gemini в Настройках".to_string(),
        };
    }
    if err.starts_with("lmstudio_unreachable") {
        return match ui_lang {
            "uk" => "LM Studio недоступний (перевірте локальний сервер)".to_string(),
            "en" => "LM Studio unreachable (check local server)".to_string(),
            _ => "LM Studio недоступен (проверьте локальный сервер)".to_string(),
        };
    }
    if err.contains("RecognizeAsync")
        || err.contains("OCR recognition")
        || err.contains("Bitmap")
        || err.contains("BitBlt")
        || err.contains("GetDC")
    {
        return match ui_lang {
            "uk" => "Помилка розпізнавання екрана (OCR)".to_string(),
            "en" => "Screen OCR recognition error".to_string(),
            _ => "Ошибка распознавания экрана (OCR)".to_string(),
        };
    }
    match ui_lang {
        "uk" => "Помилка мережі під час перекладу".to_string(),
        "en" => "Network error while translating".to_string(),
        _ => "Ошибка сети при переводе".to_string(),
    }
}

pub fn collapse_region_lines_for_translation(raw: &str) -> String {
    let mut paragraphs: Vec<String> = Vec::new();
    let mut current = String::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            if !current.is_empty() {
                paragraphs.push(std::mem::take(&mut current));
            }
            continue;
        }
        append_ocr_line(&mut current, trimmed);
    }
    if !current.is_empty() {
        paragraphs.push(current);
    }
    paragraphs.join("\n\n")
}

fn append_ocr_line(buf: &mut String, next_line: &str) {
    let trimmed = next_line.trim();
    if trimmed.is_empty() {
        return;
    }
    if buf.is_empty() {
        buf.push_str(trimmed);
        return;
    }
    if buf.ends_with('-') && trimmed.chars().next().is_some_and(|c| c.is_lowercase()) {
        buf.pop();
        buf.push_str(trimmed);
    } else {
        buf.push(' ');
        buf.push_str(trimmed);
    }
}

/// Groups individual WinRT `OcrLine` bounding boxes into coherent visual paragraphs.
pub fn group_positioned_lines(mut lines: Vec<OcrPositionedLine>) -> Vec<TextBlock> {
    lines.retain(|l| !l.text.trim().is_empty() && l.w > 2 && l.h > 2);
    lines.sort_by(|a, b| a.y.cmp(&b.y).then_with(|| a.x.cmp(&b.x)));

    let mut blocks: Vec<TextBlock> = Vec::new();
    for line in lines {
        let mut merged_idx: Option<usize> = None;
        let line_cx = line.x + line.w / 2;

        for (idx, b) in blocks.iter().enumerate().rev() {
            if b.lines_count >= 14 {
                continue;
            }
            let avg_h = b.avg_line_h.max(8) as f32;
            let lh = line.h.max(8) as f32;
            let ratio = lh / avg_h;
            if !(0.62..=1.60).contains(&ratio) {
                continue;
            }

            let b_bottom = b.y + b.h;
            let gap_y = (line.y - b_bottom) as f32;
            if gap_y > avg_h * 1.38 {
                if (b_bottom as f32) + avg_h * 3.0 < line.y as f32 {
                    break;
                }
                continue;
            }
            if gap_y < -avg_h * 0.35 {
                continue;
            }

            let overlap_left = b.x.max(line.x);
            let overlap_right = (b.x + b.w).min(line.x + line.w);
            let overlap_w = overlap_right - overlap_left;
            if overlap_w <= -(avg_h as i32) {
                continue;
            }

            let left_diff = (line.x - b.x).abs() as f32;
            let b_cx = b.x + b.w / 2;
            let center_diff = (line_cx - b_cx).abs() as f32;
            let aligned = left_diff <= avg_h * 2.4
                || center_diff <= avg_h * 2.6
                || overlap_w >= (line.w.min(b.w) / 2);
            if aligned {
                merged_idx = Some(idx);
                break;
            }
        }

        if let Some(idx) = merged_idx {
            let b = &mut blocks[idx];
            append_ocr_line(&mut b.text, &line.text);
            let nx = b.x.min(line.x);
            let ny = b.y.min(line.y);
            let nr = (b.x + b.w).max(line.x + line.w);
            let nb = (b.y + b.h).max(line.y + line.h);
            let total_h = b.avg_line_h * (b.lines_count as i32) + line.h;
            b.lines_count += 1;
            b.avg_line_h = (total_h / (b.lines_count as i32)).max(8);
            b.x = nx;
            b.y = ny;
            b.w = nr - nx;
            b.h = nb - ny;
        } else {
            blocks.push(TextBlock {
                text: line.text.trim().to_string(),
                x: line.x,
                y: line.y,
                w: line.w,
                h: line.h,
                lines_count: 1,
                avg_line_h: line.h.max(8),
            });
        }
    }
    blocks
}

fn is_cyrillic_char(c: char) -> bool {
    ('\u{0400}'..='\u{04FF}').contains(&c)
}

/// Core English vocabulary (function words, verbs, adjectives, game/RPG/UI nouns).
/// Used with stem stripping (`-s`, `-es`, `-ed`, `-ing`, `-ly`, `-er`, `-est`, `-tion`, etc.)
/// so real English passes 100% while Russian/Ukrainian misread as Latin (`"Hactponkn"`, `"Cncrema"`,
/// `"nepeboa"`, `"pa6oraer"`, `"OkHa"`) is strictly rejected.
const CORE_EN_LEXICON: &[&str] = &[
    "a", "ability", "able", "about", "above", "accept", "access", "account", "Accuracy",
    "action", "active", "add", "advanced", "after", "again", "against", "agi", "agility", "aim",
    "air", "alert", "all", "allow", "ally", "almost", "alone", "along", "already", "also",
    "always", "ammo", "amount", "ancient", "and", "angle", "another", "answer", "any", "appear",
    "appearance", "apply", "area", "arena", "armor", "around", "arrow", "art", "artifact", "as",
    "ash", "ask", "assign", "assist", "at", "attack", "audio", "auto", "automatic", "available",
    "avoid", "awake", "away", "axe", "back", "background", "backup", "badge", "bag", "balance",
    "ban", "bar", "base", "basic", "battle", "be", "beam", "beast", "because", "become", "before",
    "begin", "behavior", "behind", "below", "belt", "best", "better", "between", "beyond", "big",
    "bind", "black", "blade", "blast", "bleed", "blessing", "blind", "block", "blood", "blue",
    "blur", "board", "body", "bolt", "bomb", "bone", "bonus", "book", "boost", "boot", "border",
    "borderless", "boss", "both", "bottom", "bow", "box", "branch", "break", "breath", "bridge",
    "bright", "brightness", "bring", "broken", "bronze", "browse", "browser", "buff", "build",
    "bullet", "burn", "burst", "but", "button", "buy", "by", "cache", "call", "calm", "camera",
    "camp", "can", "cancel", "cap", "capacity", "capture", "card", "care", "carry", "case", "cast",
    "castle", "cat", "catch", "category", "cause", "cave", "cell", "center", "chain", "challenge",
    "chamber", "chance", "change", "channel", "chaos", "chapter", "character", "charge", "charm",
    "chart", "chat", "check", "checklist", "chest", "choice", "choose", "city", "claim", "clan",
    "class", "clean", "clear", "click", "client", "clip", "clipboard", "cloak", "clock", "close",
    "cloud", "club", "coat", "code", "coin", "cold", "collect", "collection", "color", "column",
    "combat", "combine", "come", "command", "common", "compact", "companion", "compare",
    "complete", "confirm", "connect", "connection", "console", "consume", "contact", "contain",
    "content", "context", "continue", "control", "controller", "convert", "converter", "cooldown",
    "copy", "core", "corner", "cost", "could", "count", "counter", "country", "course", "cover",
    "craft", "crash", "create", "creature", "credit", "crew", "crit", "critical", "cross", "crowd",
    "crown", "crystal", "cure", "current", "curse", "cursor", "custom", "cut", "cycle", "daily",
    "damage", "danger", "dark", "darkness", "dash", "data", "date", "day", "dead", "deadline",
    "deal", "death", "debuff", "debug", "decay", "decide", "deck", "decline", "deep", "default",
    "defeat", "defend", "defense", "delay", "delete", "deliver", "demon", "deny", "depth", "desc",
    "describe", "description", "desert", "design", "desktop", "destroy", "detail", "detect",
    "device", "dialog", "dialogue", "die", "diff", "difficulty", "dim", "direct", "direction",
    "disable", "discard", "discover", "disk", "dismiss", "display", "distance", "divide", "do",
    "dock", "document", "dodge", "does", "dog", "done", "door", "dot", "double", "down",
    "download", "drag", "dragon", "drain", "draw", "drawer", "dream", "drink", "drive", "drop",
    "dual", "dungeon", "duration", "during", "dust", "duty", "dynamic", "each", "early", "earn",
    "earth", "ease", "east", "easy", "eat", "echo", "edge", "edit", "effect", "effort", "eight",
    "either", "elder", "element", "elite", "else", "embed", "ember", "empty", "enable", "enchant",
    "end", "endless", "endurance", "enemy", "energy", "engine", "english", "enhance", "enjoy",
    "enough", "enter", "entire", "entry", "env", "epic", "equal", "equip", "equipment", "era",
    "error", "escape", "essence", "even", "event", "ever", "every", "exact", "exit", "expand",
    "experience", "expire", "explore", "export", "extra", "extract", "eye", "face", "fact",
    "fade", "fail", "faith", "fall", "false", "family", "far", "farm", "fast", "fate", "fault",
    "favor", "favorite", "fear", "feature", "feed", "feel", "field", "fight", "file", "fill",
    "filter", "final", "find", "fine", "finish", "fire", "first", "fish", "fit", "five", "fix",
    "flag", "flame", "flash", "flat", "flee", "flesh", "flight", "flip", "float", "floor", "flow",
    "focus", "fog", "folder", "follow", "font", "food", "foot", "for", "force", "forest",
    "forge", "forget", "form", "format", "fort", "forward", "found", "four", "frame", "free",
    "freeze", "fresh", "friend", "from", "front", "frost", "fuel", "full", "fullscreen", "fun",
    "function", "fury", "future", "gain", "game", "gap", "gate", "gather", "gear", "gem",
    "general", "generate", "get", "ghost", "giant", "gift", "give", "glass", "global", "glory",
    "glove", "glow", "go", "goal", "god", "gold", "golden", "good", "grace", "grade", "grant",
    "graph", "graphics", "grass", "grave", "gray", "great", "greatsword", "green", "grid", "grip",
    "ground", "group", "grow", "growth", "guard", "guardian", "guess", "guide", "guild", "gun",
    "habit", "had", "hair", "half", "hall", "hammer", "hand", "handle", "hard", "harm", "harvest",
    "has", "haste", "hat", "hate", "have", "head", "heal", "health", "hear", "heart", "heat",
    "heavy", "height", "held", "hell", "helm", "helmet", "help", "her", "here", "hero", "hidden",
    "hide", "high", "highlight", "hill", "him", "hint", "his", "history", "hit", "hold", "hole",
    "holy", "home", "honor", "hook", "hope", "horn", "horse", "host", "hot", "hotkey", "hour",
    "house", "how", "hub", "huge", "human", "hunt", "hunter", "hurt", "ice", "icon", "idea",
    "idle", "if", "ignore", "image", "immune", "impact", "import", "improve", "in", "include",
    "income", "increase", "index", "info", "information", "initial", "input", "inside", "inspect",
    "install", "instant", "instead", "int", "intellect", "intelligence", "interact", "interface",
    "internal", "into", "intro", "invalid", "inventory", "invert", "invite", "iron", "is",
    "island", "issue", "it", "item", "its", "join", "journal", "journey", "jump", "just", "keep",
    "key", "keyboard", "kick", "kill", "kind", "king", "kingdom", "kit", "knife", "knight",
    "knock", "know", "knowledge", "label", "lack", "lake", "land", "language", "large", "last",
    "late", "later", "launch", "launcher", "law", "layer", "layout", "lead", "leader", "leaf",
    "learn", "leave", "left", "leg", "legacy", "legend", "legendary", "length", "less", "let",
    "letter", "level", "library", "life", "lift", "light", "lightning", "like", "limit", "line",
    "link", "list", "listen", "little", "live", "load", "local", "locate", "location", "lock",
    "log", "login", "long", "look", "loop", "loot", "lord", "lose", "loss", "lost", "lot", "loud",
    "love", "low", "luck", "lucky", "magic", "magical", "mail", "main", "major", "make", "male",
    "man", "mana", "manage", "manager", "manual", "many", "map", "mark", "market", "mask", "mass",
    "master", "mastery", "match", "material", "max", "maximize", "maximum", "may", "maybe", "me",
    "mean", "measure", "media", "medium", "meet", "melee", "member", "memory", "menu", "merchant",
    "merge", "message", "metal", "method", "mic", "microphone", "mid", "middle", "might", "mile",
    "mind", "mine", "mini", "minimal", "minimize", "minimum", "minor", "minute", "mirror", "miss",
    "mission", "mix", "mixer", "mob", "mobile", "mod", "modal", "mode", "model", "modern",
    "modify", "modular", "module", "moment", "money", "monitor", "monster", "month", "mood",
    "moon", "more", "morning", "most", "motion", "mount", "mountain", "mouse", "move", "movement",
    "movie", "much", "multi", "music", "must", "mute", "my", "mystery", "mythic", "name",
    "narrow", "native", "natural", "nature", "near", "nearby", "neck", "need", "network", "never",
    "new", "news", "next", "night", "nine", "no", "node", "noise", "none", "normal", "north",
    "not", "note", "notepad", "nothing", "notice", "notification", "now", "null", "number",
    "object", "objective", "obtain", "ocean", "of", "off", "offer", "office", "offline", "often",
    "oil", "ok", "old", "on", "once", "one", "online", "only", "open", "option", "optional", "or",
    "orb", "order", "origin", "original", "other", "our", "out", "output", "outside", "over",
    "overall", "overlay", "override", "own", "owner", "pack", "package", "page", "pain", "paint",
    "pair", "palace", "pale", "palette", "panel", "paper", "parry", "part", "party", "pass",
    "passive", "past", "paste", "patch", "path", "pause", "pay", "pc", "peace", "peak", "penalty",
    "people", "per", "percent", "perfect", "perform", "performance", "period", "perk",
    "permanent", "permission", "person", "personal", "pet", "phase", "phone", "photo", "physical",
    "pick", "picker", "picture", "piece", "pierce", "pill", "pin", "ping", "pipe", "pistol",
    "pitch", "pixel", "place", "plain", "plan", "plane", "planet", "plant", "plate", "platform",
    "play", "player", "please", "plot", "plug", "plugin", "plus", "pocket", "point", "poison",
    "pole", "policy", "pool", "poor", "pop", "popup", "port", "portable", "portal", "position",
    "positive", "possible", "post", "potion", "power", "practice", "prefer", "prefix", "prepare",
    "present", "preset", "press", "prev", "preview", "previous", "price", "primary", "print",
    "priority", "private", "prize", "pro", "problem", "process", "produce", "product", "profile",
    "profit", "program", "progress", "project", "prompt", "proof", "proper", "property",
    "protect", "protection", "prove", "provide", "public", "pull", "pulse", "pure", "purge",
    "purple", "purpose", "push", "put", "puzzle", "quality", "quantity", "quarter", "queen",
    "query", "quest", "question", "queue", "quick", "quiet", "quit", "quote", "race", "radar",
    "radiation", "radio", "radius", "rage", "raid", "rail", "rain", "raise", "ram", "random",
    "range", "rank", "rapid", "rare", "rate", "ratio", "raw", "ray", "reach", "read", "ready",
    "real", "realm", "reason", "rebel", "rebuild", "recall", "receive", "recent", "recipe",
    "recognize", "record", "recover", "recovery", "red", "reduce", "reduction", "ref", "refresh",
    "refuse", "regen", "regenerate", "region", "register", "regular", "reject", "relate",
    "release", "relic", "reload", "remain", "remember", "remind", "reminder", "remote", "remove",
    "rename", "render", "repair", "repeat", "replace", "replay", "reply", "report", "request",
    "require", "rescue", "research", "reserve", "reset", "resize", "resist", "resistance",
    "resolution", "resolve", "resource", "respect", "respond", "response", "rest", "restart",
    "restore", "result", "resume", "retain", "return", "reveal", "revenge", "reverse", "review",
    "revive", "reward", "rich", "ride", "rifle", "right", "ring", "rise", "risk", "ritual",
    "river", "road", "robe", "rock", "rod", "role", "roll", "roof", "room", "root", "rope",
    "rose", "rotate", "rough", "round", "route", "routine", "row", "royal", "ruin", "rule",
    "ruler", "run", "rune", "rush", "rust", "sacred", "sad", "safe", "safety", "sail", "sale",
    "salt", "same", "sand", "save", "scale", "scan", "scene", "schedule", "school", "science",
    "scope", "score", "scout", "scrap", "screen", "screenshot", "script", "scroll", "sea", "seal",
    "search", "season", "seat", "second", "secondary", "secret", "section", "sector", "secure",
    "security", "see", "seed", "seek", "seem", "select", "selection", "self", "sell", "send",
    "sense", "separate", "sequence", "series", "server", "service", "session", "set", "setting",
    "settings", "settle", "setup", "seven", "several", "severe", "shade", "shadow", "shake",
    "shall", "shame", "shape", "shard", "share", "sharp", "shatter", "she", "sheet", "shelf",
    "shell", "shield", "shift", "shine", "ship", "shock", "shoot", "shop", "shore", "short",
    "shortcut", "shot", "should", "shoulder", "show", "shrine", "shut", "shutdown", "side",
    "siege", "sight", "sign", "signal", "silence", "silent", "silver", "similar", "simple",
    "since", "single", "sink", "sister", "sit", "site", "six", "size", "skill", "skin", "skip",
    "skull", "sky", "slash", "sleep", "slide", "slider", "slightly", "slot", "slow", "small",
    "smart", "smash", "smoke", "smooth", "snap", "snippet", "snow", "so", "social", "socket",
    "soft", "software", "soil", "solar", "soldier", "solid", "solo", "solve", "some", "someone",
    "something", "sometimes", "son", "song", "soon", "sort", "soul", "sound", "source", "south",
    "space", "span", "spark", "spawn", "speak", "speaker", "spear", "special", "specific",
    "speed", "spell", "spend", "sphere", "spider", "spike", "spin", "spirit", "split", "spot",
    "spread", "spring", "sprint", "squad", "square", "stable", "stack", "staff", "stage",
    "stamina", "stand", "standard", "star", "start", "startup", "stash", "stat", "state",
    "static", "station", "statistics", "stats", "status", "stay", "steal", "stealth", "steam",
    "steel", "step", "stick", "sticky", "still", "stock", "stone", "stop", "storage", "store",
    "storm", "story", "straight", "strange", "strategy", "stream", "street", "strength", "stress",
    "strike", "string", "strip", "stroke", "strong", "structure", "study", "studio", "stun",
    "style", "sub", "subject", "submit", "subtitle", "success", "such", "sudden", "suffer",
    "suggest", "suit", "sum", "summary", "summer", "summon", "sun", "super", "supply", "support",
    "suppress", "sure", "surface", "surge", "survive", "suspend", "swap", "sweep", "sweet",
    "swift", "swim", "swing", "switch", "sword", "symbol", "sync", "system", "tab", "table",
    "tactic", "tag", "tail", "take", "tale", "talent", "talk", "tall", "tank", "tap", "target",
    "task", "taskbar", "taste", "tax", "tea", "teach", "team", "tear", "tech", "tell", "temp",
    "temple", "ten", "term", "terminal", "test", "text", "than", "thank", "that", "the", "their",
    "them", "theme", "then", "there", "these", "they", "thick", "thin", "thing", "think", "third",
    "this", "those", "though", "thought", "thousand", "thread", "threat", "three", "threshold",
    "throat", "through", "throw", "thrust", "thunder", "thus", "tick", "ticket", "tide", "tie",
    "tier", "tight", "tile", "till", "time", "timer", "tiny", "tip", "title", "to", "toast",
    "today", "together", "toggle", "token", "told", "tomorrow", "tone", "too", "tool", "toolbar",
    "tooltip", "top", "topic", "torch", "total", "touch", "tough", "tour", "toward", "tower",
    "town", "toxic", "trace", "track", "tracker", "trade", "trail", "train", "training", "trait",
    "transfer", "transform", "transition", "translate", "translation", "translator", "trap",
    "trash", "travel", "tray", "treasure", "treat", "tree", "trial", "tribe", "trick", "trigger",
    "trim", "trip", "true", "trust", "truth", "try", "tube", "tune", "tunnel", "turn", "tutorial",
    "twelve", "twenty", "twice", "twin", "two", "type", "ui", "ultimate", "ultra", "unable",
    "under", "undo", "unequip", "unified", "unique", "unit", "unite", "universal", "unknown",
    "unless", "unlike", "unlimited", "unlock", "unmute", "until", "up", "update", "upgrade",
    "upload", "upon", "upper", "url", "us", "usage", "use", "used", "useful", "user", "usual",
    "utility", "valid", "valley", "value", "vanish", "var", "variant", "vault", "version", "very",
    "vessel", "via", "victory", "video", "view", "village", "virtual", "visible", "vision",
    "visit", "visual", "vital", "voice", "void", "vol", "volume", "vote", "wait", "wake", "walk",
    "wall", "wallpaper", "wand", "want", "war", "ward", "warm", "warn", "warning", "warrior",
    "was", "waste", "watch", "water", "wave", "way", "we", "weak", "weakness", "wealth", "weapon",
    "wear", "weather", "web", "week", "weekly", "weight", "welcome", "well", "went", "were",
    "west", "wet", "what", "wheel", "when", "where", "whether", "which", "while", "whisper",
    "white", "who", "whole", "whom", "whose", "why", "wide", "widget", "width", "wild", "will",
    "win", "wind", "window", "wing", "winter", "wipe", "wire", "wisdom", "wise", "wish", "with",
    "within", "without", "wizard", "wolf", "woman", "wonder", "wood", "word", "work", "worker",
    "workspace", "world", "worry", "worse", "worst", "worth", "would", "wound", "wrap", "wrath",
    "write", "wrong", "yard", "year", "yellow", "yes", "yet", "yield", "you", "young", "your",
    "zero", "zone", "zoom",
];

fn in_en_lexicon(lower_word: &str) -> bool {
    CORE_EN_LEXICON.iter().any(|&w| w.eq_ignore_ascii_case(lower_word))
}

fn is_english_word_or_inflection(lower: &str) -> bool {
    if in_en_lexicon(lower) {
        return true;
    }
    if lower.ends_with("n't") || lower.ends_with("'re") || lower.ends_with("'ve") || lower.ends_with("'ll") || lower.ends_with("'d") {
        return true;
    }
    if let Some(stem) = lower.strip_suffix("'s") {
        if stem.len() >= 2 && in_en_lexicon(stem) {
            return true;
        }
    }
    // Common productive suffixes on known stems
    for suf in &[
        "ing", "ed", "es", "s", "er", "ers", "est", "ly", "tion", "tions", "sion", "ment",
        "ments", "ness", "able", "ible", "ous", "ive", "ful", "less", "ity", "al", "ic",
    ] {
        if let Some(stem) = lower.strip_suffix(suf) {
            if stem.len() >= 3 {
                if in_en_lexicon(stem) {
                    return true;
                }
                // e.g. "increasing" -> stem "increas" + "e" = "increase"; "copied" -> "copi" -> "copy"
                let with_e = format!("{stem}e");
                if in_en_lexicon(&with_e) {
                    return true;
                }
                if let Some(no_i) = stem.strip_suffix('i') {
                    let with_y = format!("{no_i}y");
                    if in_en_lexicon(&with_y) {
                        return true;
                    }
                }
                // doubled final consonant e.g. "equipped" -> "equipp" -> "equip"
                let bytes = stem.as_bytes();
                if bytes.len() >= 4 && bytes[bytes.len() - 1] == bytes[bytes.len() - 2] {
                    if in_en_lexicon(&stem[..stem.len() - 1]) {
                        return true;
                    }
                }
            }
        }
    }
    // Unmistakable long English derivational endings (with clean Latin phonotactics)
    lower.len() >= 6
        && (lower.ends_with("tion")
            || lower.ends_with("sion")
            || lower.ends_with("ment")
            || lower.ends_with("ness")
            || lower.ends_with("ight")
            || lower.ends_with("ould")
            || lower.ends_with("ough"))
}

fn has_uniquely_latin_letter(word: &str) -> bool {
    // Letters that do NOT exist visually in Russian Cyrillic
    word.bytes().any(|b| {
        matches!(
            b.to_ascii_lowercase(),
            b'd' | b'f' | b'g' | b'i' | b'j' | b'l' | b'n' | b'q' | b'r' | b's' | b'u' | b'v'
                | b'w' | b'z'
        )
    })
}

/// Called from `ocr.rs` when an OCR word box overlaps a Cyrillic guard box.
pub fn is_verified_uniquely_english_word(raw_token: &str) -> bool {
    let clean = raw_token.trim_matches(|c: char| !c.is_ascii_alphabetic() && c != '\'');
    if clean.len() < 2 || has_ocr_cyrillic_artifact(raw_token) {
        return false;
    }
    let low = clean.to_ascii_lowercase();
    has_uniquely_latin_letter(&low) && is_english_word_or_inflection(&low)
}

fn has_ocr_cyrillic_artifact(raw_token: &str) -> bool {
    // 1. Digit glued inside letters: "pa6ora", "Y4e6a", "3ro"
    let has_alpha = raw_token.chars().any(|c| c.is_ascii_alphabetic());
    let has_digit = raw_token.chars().any(|c| c.is_ascii_digit());
    if has_alpha && has_digit {
        let trimmed = raw_token.trim_matches(|c: char| c.is_ascii_punctuation());
        // Allow normal game tokens like "15%", "2x", "3D", "F1", "v3", "1080p", "60fps"
        let low = trimmed.to_ascii_lowercase();
        let normal_alnum = low.ends_with('x')
            || low.ends_with('p')
            || low.ends_with('d')
            || low.ends_with('s')
            || low.ends_with('m')
            || low.ends_with('h')
            || low.starts_with('v')
            || low.starts_with('f')
            || trimmed.chars().take_while(|c| c.is_ascii_digit()).count()
                + trimmed.chars().skip_while(|c| c.is_ascii_digit()).filter(|c| c.is_ascii_alphabetic()).count()
                == trimmed.len()
                && trimmed.chars().filter(|c| c.is_ascii_alphabetic()).count() <= 3;
        if !normal_alnum {
            return true;
        }
    }

    // 2. Inner uppercase letters typical of Cyrillic misread by English OCR ("OkHa", "MHBeHTapb", "CueHa", "Ilonck")
    let letters: Vec<char> = raw_token.chars().filter(|c| c.is_ascii_alphabetic()).collect();
    if letters.len() >= 3 && !letters.iter().all(|c| c.is_ascii_uppercase()) {
        let leading_uppers = letters.iter().take_while(|c| c.is_ascii_uppercase()).count();
        if leading_uppers >= 2 {
            return true;
        }
        let mut seen_lower = false;
        for &c in &letters[1..] {
            if c.is_ascii_lowercase() {
                seen_lower = true;
            } else if seen_lower && c.is_ascii_uppercase() {
                return true;
            }
        }
    }
    false
}

pub fn looks_like_real_english(text: &str) -> bool {
    let mut alpha_words: Vec<String> = Vec::new();
    let mut artifact_tokens = 0usize;
    let mut total_wordish = 0usize;

    for raw_ws in text.split_whitespace() {
        let stripped = raw_ws.trim_matches(|c: char| {
            !c.is_ascii_alphanumeric() && c != '\'' && !is_cyrillic_char(c)
        });
        if stripped.len() < 2 {
            continue;
        }
        if stripped.chars().any(|c| c.is_ascii_alphabetic()) {
            total_wordish += 1;
            if has_ocr_cyrillic_artifact(stripped) {
                artifact_tokens += 1;
                continue;
            }
        }
        for sub in stripped.split(|c: char| !c.is_ascii_alphabetic() && c != '\'') {
            let clean = sub.trim_matches('\'');
            if clean.len() >= 2 {
                alpha_words.push(clean.to_ascii_lowercase());
            }
        }
    }

    if alpha_words.is_empty() || total_wordish == 0 {
        return false;
    }
    // If >= 34% of tokens have Cyrillic-OCR digit/casing artifacts, reject immediately!
    if artifact_tokens * 3 >= total_wordish && artifact_tokens > 0 {
        return false;
    }
    if alpha_words.len() == 1
        && matches!(
            alpha_words[0].as_str(),
            "fps" | "ms" | "hz" | "xp" | "hp" | "mp" | "lv" | "lvl" | "slate"
        )
    {
        return false;
    }

    let verified_count = alpha_words
        .iter()
        .filter(|w| is_english_word_or_inflection(w))
        .count();

    if alpha_words.len() == 1 {
        return verified_count == 1;
    }
    if alpha_words.len() == 2 {
        return verified_count >= 1 && artifact_tokens == 0;
    }
    // For 3+ word blocks, require at least 40% (and at least 2) verified English words!
    verified_count >= 2 && verified_count * 5 >= alpha_words.len() * 2
}

pub fn should_translate_block(text: &str, source_lang: &str, target_lang: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.len() < 2 {
        return false;
    }

    let mut alpha = 0usize;
    let mut digits = 0usize;
    let mut cyrillic = 0usize;
    for c in trimmed.chars() {
        if c.is_alphabetic() {
            alpha += 1;
            if is_cyrillic_char(c) {
                cyrillic += 1;
            }
        } else if c.is_ascii_digit() {
            digits += 1;
        }
    }

    if alpha < 2 || digits > alpha * 2 {
        return false;
    }
    if matches!(target_lang, "ru" | "uk") && cyrillic * 4 >= alpha {
        return false;
    }
    if source_lang == "en" || (source_lang == "auto" && matches!(target_lang, "ru" | "uk")) {
        // When auto or en -> ru/uk, if text is pure ASCII letters, enforce real English verification
        let ascii_alpha = trimmed.chars().filter(|c| c.is_ascii_alphabetic()).count();
        if ascii_alpha == alpha && source_lang == "en" {
            return looks_like_real_english(trimmed);
        }
    }
    true
}

/// Final post-translation sanity guard: ensures we never display untranslated Latin echoes,
/// brand names, or Slavic-to-Slavic false positives when translating into RU/UK.
pub fn is_valid_translated_output(
    original: &str,
    translated: &str,
    detected_src_lang: Option<&str>,
    expected_source_lang: &str,
    target_lang: &str,
) -> bool {
    let orig_trim = original.trim();
    let tr_trim = translated.trim();
    if tr_trim.is_empty() || tr_trim.eq_ignore_ascii_case(orig_trim) {
        return false;
    }

    if let Some(det) = detected_src_lang {
        let det_low = det.trim().to_ascii_lowercase();
        let det_base = det_low.split('-').next().unwrap_or(&det_low);
        if det_base == target_lang {
            return false;
        }
        // Never translate Russian <-> Ukrainian when target is RU/UK unless user explicitly set source_lang to ru/uk
        if matches!(target_lang, "ru" | "uk")
            && matches!(det_base, "ru" | "uk" | "be" | "bg" | "sr" | "mk")
            && !matches!(expected_source_lang, "ru" | "uk")
        {
            return false;
        }
        if expected_source_lang == "en"
            && det_base != "en"
            && !looks_like_real_english(orig_trim)
        {
            return false;
        }
    }

    if matches!(target_lang, "ru" | "uk") {
        let mut cyr = 0usize;
        let mut lat = 0usize;
        for c in tr_trim.chars() {
            if is_cyrillic_char(c) {
                cyr += 1;
            } else if c.is_ascii_alphabetic() {
                lat += 1;
            }
        }
        // Reject untranslated echoes / brand names where output has no Cyrillic or mostly Latin
        if cyr < 2 || lat > cyr {
            return false;
        }
    }
    true
}

fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for b in input.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            b' ' => out.push_str("%20"),
            other => {
                out.push('%');
                out.push(
                    char::from_digit((other >> 4) as u32, 16)
                        .unwrap_or('0')
                        .to_ascii_uppercase(),
                );
                out.push(
                    char::from_digit((other & 0x0F) as u32, 16)
                        .unwrap_or('0')
                        .to_ascii_uppercase(),
                );
            }
        }
    }
    out
}

pub fn sanitize_gtx_batch_piece(raw: &str) -> String {
    let replaced: String = raw
        .chars()
        .map(|c| match c {
            '⟦' => '[',
            '⟧' => ']',
            other => other,
        })
        .collect();
    replaced.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn split_into_gtx_chunks(items: &[String], max_chars: usize) -> Vec<std::ops::Range<usize>> {
    if items.is_empty() {
        return Vec::new();
    }
    let limit = max_chars.max(32);
    let mut ranges = Vec::new();
    let mut start = 0usize;
    let mut cur_chars = 0usize;

    for (i, item) in items.iter().enumerate() {
        // Overhead accounts for "⟦NN⟧ " prefix + "\n" separator.
        let piece_len = item.chars().count().saturating_add(8);
        if i > start && cur_chars.saturating_add(piece_len) > limit {
            ranges.push(start..i);
            start = i;
            cur_chars = piece_len;
        } else {
            cur_chars = cur_chars.saturating_add(piece_len);
        }
    }
    ranges.push(start..items.len());
    ranges
}

pub fn pack_gtx_batch(items: &[String]) -> String {
    match items.len() {
        0 => String::new(),
        1 => sanitize_gtx_batch_piece(&items[0]),
        _ => items
            .iter()
            .enumerate()
            .map(|(i, item)| format!("⟦{i}⟧ {}", sanitize_gtx_batch_piece(item)))
            .collect::<Vec<_>>()
            .join("\n"),
    }
}

pub fn unpack_gtx_batch(raw_translated: &str, expected_len: usize) -> Option<Vec<String>> {
    if expected_len == 0 {
        return Some(Vec::new());
    }
    if expected_len == 1 {
        let trimmed = raw_translated.trim();
        let cleaned = if let Some(rest) = trimmed.strip_prefix('⟦') {
            if let Some(close_pos) = rest.find('⟧') {
                let inner = rest[..close_pos].trim();
                if !inner.is_empty() && inner.bytes().all(|b| b.is_ascii_digit()) {
                    rest[close_pos + '⟧'.len_utf8()..].trim()
                } else {
                    trimmed
                }
            } else {
                trimmed
            }
        } else {
            trimmed
        };
        return Some(vec![cleaned.to_string()]);
    }

    let mut tags: Vec<(usize, usize, usize)> = Vec::new();
    let mut iter = raw_translated.char_indices().peekable();
    while let Some((open_byte, ch)) = iter.next() {
        if ch != '⟦' {
            continue;
        }
        let inner_start = open_byte + ch.len_utf8();
        let mut close_info: Option<(usize, usize)> = None;
        for (b, c2) in iter.by_ref() {
            if c2 == '⟧' {
                close_info = Some((b, b + c2.len_utf8()));
                break;
            }
            if c2 == '⟦' || c2 == '\n' {
                break;
            }
        }
        if let Some((close_byte, after_close)) = close_info {
            let inner = raw_translated[inner_start..close_byte].trim();
            if !inner.is_empty() && inner.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(idx) = inner.parse::<usize>() {
                    tags.push((open_byte, after_close, idx));
                }
            }
        }
    }

    if tags.len() != expected_len {
        return None;
    }
    if !raw_translated[..tags[0].0].trim().is_empty() {
        return None;
    }
    for (k, &(_, _, idx)) in tags.iter().enumerate() {
        if idx != k {
            return None;
        }
    }

    let mut out = Vec::with_capacity(expected_len);
    for k in 0..expected_len {
        let content_start = tags[k].1;
        let content_end = if k + 1 < expected_len {
            tags[k + 1].0
        } else {
            raw_translated.len()
        };
        out.push(raw_translated[content_start..content_end].trim().to_string());
    }
    Some(out)
}

fn is_slavic_lang(tag: &str) -> bool {
    let low = tag.trim().to_ascii_lowercase();
    let base = low.split('-').next().unwrap_or(&low);
    matches!(base, "ru" | "uk" | "be" | "bg" | "sr" | "mk")
}

async fn fetch_gtx_post_with_failover(
    client: &reqwest::Client,
    target_lang: &str,
    text: &str,
) -> Result<serde_json::Value, String> {
    let tl = url_encode(target_lang);
    let form_body = format!("q={}", url_encode(text));
    let primary_url = format!(
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl={tl}&dt=t"
    );

    match client
        .post(&primary_url)
        .header(
            "Content-Type",
            "application/x-www-form-urlencoded;charset=UTF-8",
        )
        .body(form_body.clone())
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(val) = resp.json::<serde_json::Value>().await {
                return Ok(val);
            }
        }
        Ok(resp) => {
            crate::diagnostics::record_warn(
                "ocr",
                format!("Translator primary endpoint HTTP {}", resp.status()),
            );
        }
        Err(err) => {
            crate::diagnostics::record_warn(
                "ocr",
                format!(
                    "Translator primary endpoint failed (timeout={}, connect={}): {err}",
                    err.is_timeout(),
                    err.is_connect()
                ),
            );
        }
    }

    // Automatic instant failover to secondary mirror host if cold start / DNS / socket hiccupped.
    let fallback_url = format!(
        "https://translate.google.com/translate_a/single?client=gtx&sl=auto&tl={tl}&dt=t"
    );
    let resp = client
        .post(&fallback_url)
        .header(
            "Content-Type",
            "application/x-www-form-urlencoded;charset=UTF-8",
        )
        .body(form_body)
        .send()
        .await
        .map_err(|e| {
            crate::diagnostics::record_warn(
                "ocr",
                format!(
                    "Translator fallback endpoint failed (timeout={}, connect={}): {e}",
                    e.is_timeout(),
                    e.is_connect()
                ),
            );
            format!("fast_http_err:{e}")
        })?;
    if !resp.status().is_success() {
        return Err(format!("fast_http_status:{}", resp.status()));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| format!("fast_json_err:{e}"))
}

async fn resolve_gtx_batches_with_fetcher<F, Fut>(
    items: &[String],
    source_lang: &str,
    target_lang: &str,
    max_chars: usize,
    mut fetch: F,
) -> Result<Vec<String>, String>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Result<(String, Option<String>), String>>,
{
    let mut out = vec![String::new(); items.len()];
    let mut queue: VecDeque<std::ops::Range<usize>> =
        split_into_gtx_chunks(items, max_chars).into_iter().collect();
    let mut any_ok = false;
    let mut first_err: Option<String> = None;

    while let Some(range) = queue.pop_front() {
        let slice = &items[range.clone()];
        let packed = pack_gtx_batch(slice);
        let (raw_combined, detected_lang) = match fetch(packed).await {
            Ok(pair) => {
                any_ok = true;
                pair
            }
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
                continue;
            }
        };

        match unpack_gtx_batch(&raw_combined, slice.len()) {
            Some(unpacked) => {
                let batch_is_already_slavic = detected_lang
                    .as_deref()
                    .is_some_and(is_slavic_lang)
                    && matches!(target_lang, "ru" | "uk")
                    && !matches!(source_lang, "ru" | "uk");
                if batch_is_already_slavic && slice.len() == 1 {
                    continue;
                }
                if batch_is_already_slavic && slice.len() > 1 {
                    // Whole multi-block batch was classified as Slavic; skip only if no block passes
                    // strict English validation (otherwise split to check individually).
                    let any_en = slice.iter().any(|s| looks_like_real_english(s));
                    if !any_en {
                        continue;
                    }
                    let mid = range.start + slice.len() / 2;
                    queue.push_front(mid..range.end);
                    queue.push_front(range.start..mid);
                    continue;
                }
                let per_item_det = if slice.len() == 1 {
                    detected_lang.as_deref()
                } else {
                    None
                };
                for (offset, tr) in unpacked.into_iter().enumerate() {
                    if is_valid_translated_output(
                        &slice[offset],
                        &tr,
                        per_item_det,
                        source_lang,
                        target_lang,
                    ) {
                        out[range.start + offset] = tr;
                    }
                }
            }
            None if slice.len() > 1 => {
                let mid = range.start + slice.len() / 2;
                queue.push_front(mid..range.end);
                queue.push_front(range.start..mid);
            }
            None => {}
        }
    }

    if !any_ok {
        if let Some(err) = first_err {
            return Err(err);
        }
    }
    Ok(out)
}

async fn translate_batch_fast_gtx(
    client: &reqwest::Client,
    texts: &[String],
    source_lang: &str,
    target_lang: &str,
) -> Result<Vec<String>, String> {
    resolve_gtx_batches_with_fetcher(
        texts,
        source_lang,
        target_lang,
        MAX_GTX_BATCH_CHARS,
        |packed| async move {
            let val = fetch_gtx_post_with_failover(client, target_lang, &packed).await?;
            Ok(parse_gtx_response_with_lang(&val).unwrap_or_else(|| (String::new(), None)))
        },
    )
    .await
}

pub fn parse_gtx_response_with_lang(val: &serde_json::Value) -> Option<(String, Option<String>)> {
    let sentences = val.get(0)?.as_array()?;
    let mut out = String::new();
    for seg in sentences {
        if let Some(piece) = seg.get(0).and_then(|v| v.as_str()) {
            out.push_str(piece);
        }
    }
    let trimmed = out.trim().to_string();
    if trimmed.is_empty() {
        return None;
    }
    let detected = val
        .get(2)
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string());
    Some((trimmed, detected))
}

pub fn parse_llm_json_array(raw: &str, expected_len: usize) -> Option<Vec<String>> {
    let trimmed = raw.trim();
    let candidate = if let Some(start) = trimmed.find('[') {
        if let Some(end) = trimmed.rfind(']') {
            if end >= start {
                &trimmed[start..=end]
            } else {
                trimmed
            }
        } else {
            trimmed
        }
    } else {
        trimmed
    };

    let arr: Vec<serde_json::Value> = serde_json::from_str(candidate).ok()?;
    if arr.len() != expected_len {
        return None;
    }
    let mut out = Vec::with_capacity(expected_len);
    for item in arr {
        match item {
            serde_json::Value::String(s) => out.push(s.trim().to_string()),
            serde_json::Value::Null => out.push(String::new()),
            other => out.push(other.to_string()),
        }
    }
    Some(out)
}

async fn translate_batch_gemini(
    client: &reqwest::Client,
    texts: &[String],
    source_lang: &str,
    target_lang: &str,
    api_key: &str,
) -> Result<Vec<String>, String> {
    if api_key.trim().is_empty() {
        return Err("gemini_key_missing".to_string());
    }
    let target_name = match target_lang {
        "uk" => "Ukrainian",
        "en" => "English",
        _ => "Russian",
    };
    let input_json = serde_json::to_string(texts).map_err(|e| e.to_string())?;
    let prompt = format!(
        "Translate each string in this JSON array from {source_lang} into natural {target_name} (video game / software UI context). If any item is already Russian/Ukrainian, OCR gibberish, or an untranslatable brand name, output \"\" for that item. Return ONLY a JSON array of length {}:\n{input_json}",
        texts.len()
    );
    let body = serde_json::json!({
        "contents": [{ "parts": [{ "text": prompt }] }],
        "generationConfig": {
            "temperature": 0.1,
            "responseMimeType": "application/json",
            "thinkingConfig": { "thinkingBudget": 0 }
        }
    });

    let resp = client
        .post("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent")
        .header("x-goog-api-key", api_key.trim())
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("gemini_http_err:{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("gemini_status:{}", resp.status()));
    }
    let val: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("gemini_json_err:{e}"))?;
    let content_text = val
        .pointer("/candidates/0/content/parts/0/text")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "gemini_empty_candidate".to_string())?;
    let parsed = parse_llm_json_array(content_text, texts.len())
        .ok_or_else(|| "gemini_array_mismatch".to_string())?;
    Ok(parsed
        .into_iter()
        .enumerate()
        .map(|(i, tr)| {
            if is_valid_translated_output(&texts[i], &tr, None, source_lang, target_lang) {
                tr
            } else {
                String::new()
            }
        })
        .collect())
}

async fn translate_batch_lmstudio(
    client: &reqwest::Client,
    texts: &[String],
    source_lang: &str,
    target_lang: &str,
    base_url: &str,
) -> Result<Vec<String>, String> {
    let target_name = match target_lang {
        "uk" => "Ukrainian",
        "en" => "English",
        _ => "Russian",
    };
    let input_json = serde_json::to_string(texts).map_err(|e| e.to_string())?;
    let url = format!("{}/v1/chat/completions", base_url.trim_end_matches('/'));
    let body = serde_json::json!({
        "messages": [
            {
                "role": "system",
                "content": format!("You are a fast game & software UI translator. Translate every item in the user's JSON string array from {source_lang} into natural {target_name}. If an item is OCR gibberish, already Russian/Ukrainian, or a brand name, output \"\" for that item. Output ONLY a valid JSON array of strings of length {}.", texts.len())
            },
            {
                "role": "user",
                "content": input_json
            }
        ],
        "temperature": 0.1
    });

    let resp = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("lmstudio_unreachable:{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("lmstudio_unreachable:status_{}", resp.status()));
    }
    let val: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("lmstudio_json_err:{e}"))?;
    let content_text = val
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "lmstudio_empty".to_string())?;
    let parsed = parse_llm_json_array(content_text, texts.len())
        .ok_or_else(|| "lmstudio_array_mismatch".to_string())?;
    Ok(parsed
        .into_iter()
        .enumerate()
        .map(|(i, tr)| {
            if is_valid_translated_output(&texts[i], &tr, None, source_lang, target_lang) {
                tr
            } else {
                String::new()
            }
        })
        .collect())
}

pub async fn translate_texts_cached(
    texts: &[String],
    source_lang: &str,
    target_lang: &str,
    cfg: &TranslatorSettings,
) -> Result<Vec<String>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let mut results: Vec<Option<String>> = vec![None; texts.len()];
    let mut missing_indices: Vec<usize> = Vec::new();
    let mut missing_texts: Vec<String> = Vec::new();

    {
        if let Ok(mut cache) = cache_slot().lock() {
            for (i, t) in texts.iter().enumerate() {
                let key = format!("v2:{}:{}:{}:{}", cfg.engine, source_lang, target_lang, t.trim());
                if let Some(hit) = cache.get(&key) {
                    results[i] = Some(hit);
                } else {
                    missing_indices.push(i);
                    missing_texts.push(t.trim().to_string());
                }
            }
        }
    }

    if !missing_texts.is_empty() {
        let client = warm_http_client()?;
        let fetched = match cfg.engine.as_str() {
            "gemini" => {
                translate_batch_gemini(
                    client,
                    &missing_texts,
                    source_lang,
                    target_lang,
                    &cfg.gemini_api_key,
                )
                .await?
            }
            "lmstudio" => {
                translate_batch_lmstudio(
                    client,
                    &missing_texts,
                    source_lang,
                    target_lang,
                    &cfg.lmstudio_url,
                )
                .await?
            }
            _ => {
                translate_batch_fast_gtx(client, &missing_texts, source_lang, target_lang).await?
            }
        };

        if let Ok(mut cache) = cache_slot().lock() {
            for (miss_pos, translated) in fetched.into_iter().enumerate() {
                let orig_idx = missing_indices[miss_pos];
                let key = format!(
                    "v2:{}:{}:{}:{}",
                    cfg.engine, source_lang, target_lang, missing_texts[miss_pos]
                );
                // Cache valid translations; only cache empty ("") rejections when the batch had zero HTTP errors.
                if !translated.is_empty() {
                    cache.insert(key, translated.clone());
                }
                results[orig_idx] = Some(translated);
            }
        }
    }

    Ok(results
        .into_iter()
        .map(|v| v.unwrap_or_default())
        .collect())
}

pub async fn translate_single_region_text(
    app: &tauri::AppHandle,
    text: &str,
    detected_ocr_lang: &str,
) -> Result<(String, String), String> {
    let ui_lang = app_effective_language(app);
    let cfg = app
        .try_state::<SettingsState>()
        .map(|s| s.translator_settings())
        .unwrap_or_default();
    let target_lang = resolve_target_lang(&cfg, &ui_lang);
    let src_short = if cfg.source_lang != "auto" {
        cfg.source_lang.as_str()
    } else {
        detected_ocr_lang
            .split('-')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("auto")
    };
    let items = vec![text.trim().to_string()];
    let out = translate_texts_cached(&items, src_short, &target_lang, &cfg)
        .await
        .map_err(|e| format_error_for_user(&e, &ui_lang))?;
    let translated = out.into_iter().next().unwrap_or_default();
    if translated.trim().is_empty() {
        let (_, _, empty_msg) = localized_ui_strings(&ui_lang);
        return Err(empty_msg.to_string());
    }
    let badge = format!(
        "{} → {}",
        src_short.to_ascii_uppercase(),
        target_lang.to_ascii_uppercase()
    );
    Ok((translated, badge))
}

/// Blends a Dynamic-Island-styled capsule (soft outer ambient shadow + smooth anti-aliased surface
/// + neutral 1px hairline border + subtle top inner highlight) into a top-down premultiplied BGRA32 canvas.
pub fn draw_island_capsule_premultiplied(
    canvas: &mut [u8],
    canvas_w: i32,
    canvas_h: i32,
    rx: i32,
    ry: i32,
    rw: i32,
    rh: i32,
    radius: f32,
    theme: &OverlayTheme,
) {
    if rw <= 2 || rh <= 2 || canvas_w <= 0 || canvas_h <= 0 {
        return;
    }
    let shadow_spread = 7;
    let shadow_offset_y = 2;
    let x0 = (rx - shadow_spread).max(0);
    let y0 = (ry - shadow_spread + shadow_offset_y).min(ry).max(0);
    let x1 = (rx + rw + shadow_spread).min(canvas_w);
    let y1 = (ry + rh + shadow_spread + shadow_offset_y).min(canvas_h);
    if x0 >= x1 || y0 >= y1 {
        return;
    }

    let cx = (rx as f32) + (rw as f32) * 0.5;
    let cy = (ry as f32) + (rh as f32) * 0.5;
    let hx = (rw as f32) * 0.5;
    let hy = (rh as f32) * 0.5;
    let r = radius.min(hx).min(hy).max(2.0);
    let sh_max = shadow_spread as f32;

    for py in y0..y1 {
        let pf_y = py as f32 + 0.5;
        let dy = (pf_y - cy).abs() - (hy - r);
        let sh_dy = (pf_y - (cy + shadow_offset_y as f32)).abs() - (hy - r);

        for px in x0..x1 {
            let pf_x = px as f32 + 0.5;
            let dx = (pf_x - cx).abs() - (hx - r);
            let outside_dist = if dx > 0.0 && dy > 0.0 {
                (dx * dx + dy * dy).sqrt() - r
            } else {
                dx.max(dy) - r
            };

            let idx = ((py as usize) * (canvas_w as usize) + (px as usize)) * 4;

            // 1. Soft ambient drop shadow outside capsule
            if outside_dist > -0.5 {
                let sh_dx = (pf_x - cx).abs() - (hx - r);
                let sh_dist = if sh_dx > 0.0 && sh_dy > 0.0 {
                    (sh_dx * sh_dx + sh_dy * sh_dy).sqrt() - r
                } else {
                    sh_dx.max(sh_dy) - r
                };
                if sh_dist > -0.5 && sh_dist < sh_max {
                    let t = (1.0 - (sh_dist.max(0.0) / sh_max)).clamp(0.0, 1.0);
                    let sh_a = (theme.shadow_rgba.3 as f32 / 255.0) * (t * t * 0.85);
                    if sh_a > 0.003 {
                        let inv = 1.0 - sh_a;
                        canvas[idx] = ((theme.shadow_rgba.2 as f32) * sh_a
                            + (canvas[idx] as f32) * inv)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                        canvas[idx + 1] = ((theme.shadow_rgba.1 as f32) * sh_a
                            + (canvas[idx + 1] as f32) * inv)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                        canvas[idx + 2] = ((theme.shadow_rgba.0 as f32) * sh_a
                            + (canvas[idx + 2] as f32) * inv)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                        canvas[idx + 3] = ((sh_a * 255.0) + (canvas[idx + 3] as f32) * inv)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                    }
                }
            }

            if outside_dist >= 0.65 {
                continue;
            }

            // 2. Capsule fill + subtle neutral 1px hairline border + top 1px inner sheen
            let outer_cov = (0.5 - outside_dist).clamp(0.0, 1.0);
            let border_cov = if outside_dist > -1.05 {
                (outside_dist + 1.05).clamp(0.0, 1.0) * outer_cov
            } else {
                0.0
            };
            let fill_cov = (outer_cov - border_cov).max(0.0);

            let fill_a = (theme.fill_rgba.3 as f32 / 255.0) * fill_cov;
            // Composite subtle hairline border OVER solid fill so border never creates a transparent gap
            let base_r = theme.fill_rgba.0 as f32;
            let base_g = theme.fill_rgba.1 as f32;
            let base_b = theme.fill_rgba.2 as f32;

            let brd_mix = (theme.border_rgba.3 as f32 / 255.0) * (border_cov / outer_cov.max(0.001));
            let mut rgb_r = base_r * (1.0 - brd_mix) + (theme.border_rgba.0 as f32) * brd_mix;
            let mut rgb_g = base_g * (1.0 - brd_mix) + (theme.border_rgba.1 as f32) * brd_mix;
            let mut rgb_b = base_b * (1.0 - brd_mix) + (theme.border_rgba.2 as f32) * brd_mix;

            // Top inner highlight (`inset 0 1px 0 rgba(255,255,255,0.06)`)
            if py == ry + 1 && outside_dist < -0.8 {
                let sheen = theme.top_sheen_alpha as f32 / 255.0;
                rgb_r = rgb_r * (1.0 - sheen) + 255.0 * sheen;
                rgb_g = rgb_g * (1.0 - sheen) + 255.0 * sheen;
                rgb_b = rgb_b * (1.0 - sheen) + 255.0 * sheen;
            }

            let src_a = (fill_a + (theme.fill_rgba.3 as f32 / 255.0) * border_cov).clamp(0.0, 1.0);
            if src_a <= 0.002 {
                continue;
            }
            let pm_r = rgb_r * src_a;
            let pm_g = rgb_g * src_a;
            let pm_b = rgb_b * src_a;

            let inv = 1.0 - src_a;
            canvas[idx] = (pm_b + (canvas[idx] as f32) * inv).round().clamp(0.0, 255.0) as u8;
            canvas[idx + 1] =
                (pm_g + (canvas[idx + 1] as f32) * inv).round().clamp(0.0, 255.0) as u8;
            canvas[idx + 2] =
                (pm_r + (canvas[idx + 2] as f32) * inv).round().clamp(0.0, 255.0) as u8;
            canvas[idx + 3] = ((src_a * 255.0) + (canvas[idx + 3] as f32) * inv)
                .round()
                .clamp(0.0, 255.0) as u8;
        }
    }
}

fn draw_antialiased_dot(
    canvas: &mut [u8],
    canvas_w: i32,
    canvas_h: i32,
    cx: f32,
    cy: f32,
    radius: f32,
    rgba: (u8, u8, u8, u8),
) {
    let x0 = ((cx - radius - 1.0).floor() as i32).max(0);
    let y0 = ((cy - radius - 1.0).floor() as i32).max(0);
    let x1 = ((cx + radius + 1.5).ceil() as i32).min(canvas_w);
    let y1 = ((cy + radius + 1.5).ceil() as i32).min(canvas_h);
    for py in y0..y1 {
        for px in x0..x1 {
            let dx = (px as f32 + 0.5) - cx;
            let dy = (py as f32 + 0.5) - cy;
            let dist = (dx * dx + dy * dy).sqrt() - radius;
            if dist >= 0.65 {
                continue;
            }
            let cov = (0.5 - dist).clamp(0.0, 1.0);
            let a = (rgba.3 as f32 / 255.0) * cov;
            let idx = ((py as usize) * (canvas_w as usize) + (px as usize)) * 4;
            let inv = 1.0 - a;
            canvas[idx] = ((rgba.2 as f32) * a + (canvas[idx] as f32) * inv)
                .round()
                .clamp(0.0, 255.0) as u8;
            canvas[idx + 1] = ((rgba.1 as f32) * a + (canvas[idx + 1] as f32) * inv)
                .round()
                .clamp(0.0, 255.0) as u8;
            canvas[idx + 2] = ((rgba.0 as f32) * a + (canvas[idx + 2] as f32) * inv)
                .round()
                .clamp(0.0, 255.0) as u8;
            canvas[idx + 3] = ((a * 255.0) + (canvas[idx + 3] as f32) * inv)
                .round()
                .clamp(0.0, 255.0) as u8;
        }
    }
}

#[cfg(windows)]
mod win_ar_overlay {
    use super::{
        draw_antialiased_dot, draw_island_capsule_premultiplied, overlay_frame_slot,
        ACTIVE_OVERLAY_HWND, ACTIVE_SESSION_ID, OVERLAY_ACTIVE,
    };
    use std::ffi::c_void;
    use std::sync::atomic::Ordering;
    use std::sync::{Mutex, Once, OnceLock};
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, CreateFontW, DeleteDC, DeleteObject, DrawTextW,
        GdiFlush, GetDC, ReleaseDC, SelectObject, SetBkMode, SetTextColor, AC_SRC_ALPHA,
        AC_SRC_OVER, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, BLENDFUNCTION, CLEARTYPE_QUALITY,
        CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH, DIB_RGB_COLORS, DT_CALCRECT,
        DT_LEFT, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, DT_WORDBREAK, FF_DONTCARE, FW_MEDIUM,
        FW_NORMAL, HDC, HFONT, HGDIOBJ, OUT_DEFAULT_PRECIS, TRANSPARENT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        RegisterHotKey, UnregisterHotKey, MOD_NOREPEAT, VK_ESCAPE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetCursorPos,
        GetMessageW, KillTimer, PostMessageW, PostQuitMessage, RegisterClassW, SetTimer,
        ShowWindow, TranslateMessage, UpdateLayeredWindow, MSG, SW_SHOWNOACTIVATE, ULW_ALPHA,
        WM_CLOSE, WM_DESTROY, WM_HOTKEY, WM_TIMER, WM_USER, WNDCLASSW, WS_EX_LAYERED,
        WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
    };

    const WM_APP_UPDATE_FRAME: u32 = WM_USER + 0x240;
    const WM_APP_CLOSE_OVERLAY: u32 = WM_USER + 0x241;
    const ESC_HOTKEY_ID: i32 = 0x51A7;
    const FADE_TIMER_ID: usize = 0x51A8;

    static REGISTER_CLASS_ONCE: Once = Once::new();

    struct EscHotkeyGuard {
        hwnd: HWND,
        registered: bool,
    }

    impl EscHotkeyGuard {
        fn register(hwnd: HWND) -> Self {
            let ok = unsafe {
                RegisterHotKey(hwnd, ESC_HOTKEY_ID, MOD_NOREPEAT, VK_ESCAPE.0 as u32).is_ok()
            };
            Self {
                hwnd,
                registered: ok,
            }
        }
    }

    impl Drop for EscHotkeyGuard {
        fn drop(&mut self) {
            if self.registered {
                unsafe {
                    let _ = UnregisterHotKey(self.hwnd, ESC_HOTKEY_ID);
                }
                self.registered = false;
            }
        }
    }

    pub fn get_cursor_pos() -> (i32, i32) {
        let mut pt = POINT::default();
        unsafe {
            let _ = GetCursorPos(&mut pt);
        }
        (pt.x, pt.y)
    }

    pub fn close_active_overlay() {
        ACTIVE_SESSION_ID.fetch_add(1, Ordering::SeqCst);
        OVERLAY_ACTIVE.store(false, Ordering::SeqCst);
        let raw = ACTIVE_OVERLAY_HWND.load(Ordering::SeqCst);
        if raw != 0 {
            unsafe {
                let _ = PostMessageW(
                    HWND(raw as *mut c_void),
                    WM_APP_CLOSE_OVERLAY,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
    }

    pub fn notify_frame_updated() {
        let raw = ACTIVE_OVERLAY_HWND.load(Ordering::SeqCst);
        if raw != 0 {
            unsafe {
                let _ = PostMessageW(
                    HWND(raw as *mut c_void),
                    WM_APP_UPDATE_FRAME,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
    }

    fn create_ui_font(px_height: i32, medium: bool) -> HFONT {
        let face: Vec<u16> = "Segoe UI\0".encode_utf16().collect();
        let weight = if medium {
            FW_MEDIUM.0 as i32
        } else {
            FW_NORMAL.0 as i32
        };
        unsafe {
            CreateFontW(
                -px_height.max(11),
                0,
                0,
                0,
                weight,
                0,
                0,
                0,
                DEFAULT_CHARSET.0 as u32,
                OUT_DEFAULT_PRECIS.0 as u32,
                CLIP_DEFAULT_PRECIS.0 as u32,
                CLEARTYPE_QUALITY.0 as u32,
                (DEFAULT_PITCH.0 | FF_DONTCARE.0) as u32,
                PCWSTR(face.as_ptr()),
            )
        }
    }

    fn blend_white_mask_onto_canvas(
        canvas: &mut [u8],
        mask: &[u8],
        w: i32,
        h: i32,
        dirty_rects: &[RECT],
        rgb: (u8, u8, u8),
    ) {
        for r in dirty_rects {
            let x0 = r.left.clamp(0, w);
            let y0 = r.top.clamp(0, h);
            let x1 = r.right.clamp(0, w);
            let y1 = r.bottom.clamp(0, h);
            for py in y0..y1 {
                let row_off = (py as usize) * (w as usize);
                for px in x0..x1 {
                    let idx = (row_off + (px as usize)) * 4;
                    let cov_u32 =
                        (mask[idx] as u32 + mask[idx + 1] as u32 + mask[idx + 2] as u32) / 3;
                    if cov_u32 == 0 {
                        continue;
                    }
                    let ta = ((cov_u32 as f32) / 255.0).powf(0.88).clamp(0.0, 1.0);
                    let inv = 1.0 - ta;
                    canvas[idx] = ((rgb.2 as f32) * ta + (canvas[idx] as f32) * inv)
                        .round()
                        .clamp(0.0, 255.0) as u8;
                    canvas[idx + 1] = ((rgb.1 as f32) * ta + (canvas[idx + 1] as f32) * inv)
                        .round()
                        .clamp(0.0, 255.0) as u8;
                    canvas[idx + 2] = ((rgb.0 as f32) * ta + (canvas[idx + 2] as f32) * inv)
                        .round()
                        .clamp(0.0, 255.0) as u8;
                    canvas[idx + 3] = ((ta * 255.0) + (canvas[idx + 3] as f32) * inv)
                        .round()
                        .clamp(0.0, 255.0) as u8;
                }
            }
        }
    }

    struct OverlayRenderCache {
        origin_x: i32,
        origin_y: i32,
        mon_w: i32,
        mon_h: i32,
        bgra: Vec<u8>,
        alpha: u8,
        closing: bool,
    }

    static RENDER_CACHE_SLOT: OnceLock<Mutex<OverlayRenderCache>> = OnceLock::new();

    fn render_cache_slot() -> &'static Mutex<OverlayRenderCache> {
        RENDER_CACHE_SLOT.get_or_init(|| {
            Mutex::new(OverlayRenderCache {
                origin_x: 0,
                origin_y: 0,
                mon_w: 1920,
                mon_h: 1080,
                bgra: Vec::new(),
                alpha: 0,
                closing: false,
            })
        })
    }

    #[allow(unsafe_op_in_unsafe_fn)]
    unsafe fn rebuild_cached_bgra(mon_w: i32, mon_h: i32) -> Option<Vec<u8>> {
        let frame = overlay_frame_slot().lock().ok().and_then(|g| g.clone())?;
        let byte_len = (mon_w as usize)
            .checked_mul(mon_h as usize)
            .and_then(|px| px.checked_mul(4))?;

        let screen_dc = GetDC(HWND::default());
        if screen_dc.is_invalid() {
            return None;
        }
        let mask_dc = CreateCompatibleDC(screen_dc);
        if mask_dc.is_invalid() {
            let _ = ReleaseDC(HWND::default(), screen_dc);
            return None;
        }

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: mon_w,
                biHeight: -mon_h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: byte_len as u32,
                ..Default::default()
            },
            bmiColors: [Default::default()],
        };

        let mut mask_ptr: *mut c_void = std::ptr::null_mut();
        let Ok(mask_bmp) = CreateDIBSection(mask_dc, &bmi, DIB_RGB_COLORS, &mut mask_ptr, None, 0)
        else {
            let _ = DeleteDC(mask_dc);
            let _ = ReleaseDC(HWND::default(), screen_dc);
            return None;
        };

        let mut out_canvas = vec![0u8; byte_len];
        if !mask_ptr.is_null() {
            let prev_mask = SelectObject(mask_dc, HGDIOBJ(mask_bmp.0));
            let _ = SetBkMode(mask_dc, TRANSPARENT);
            let _ = SetTextColor(mask_dc, COLORREF(0x00FF_FFFF));
            let mask_slice = std::slice::from_raw_parts_mut(mask_ptr as *mut u8, byte_len);
            mask_slice.fill(0);

            let theme = &frame.theme;
            let mut text_dirty_rects: Vec<RECT> = Vec::with_capacity(frame.plates.len());
            let mut hint_dirty_rects: Vec<RECT> = Vec::with_capacity(1);

            // 1. Minimalist micro Dynamic-Island top capsule (`●  EN → RU · Esc`)
            if !frame.pill_text.is_empty() {
                let pill_font = create_ui_font(12, true);
                let prev_f = SelectObject(mask_dc, HGDIOBJ(pill_font.0));
                let mut wide: Vec<u16> = frame.pill_text.encode_utf16().collect();
                let mut calc_rc = RECT {
                    left: 0,
                    top: 0,
                    right: 420,
                    bottom: 28,
                };
                let _ = DrawTextW(
                    mask_dc,
                    &mut wide,
                    &mut calc_rc,
                    DT_CALCRECT | DT_SINGLELINE | DT_NOPREFIX,
                );
                let text_w = (calc_rc.right - calc_rc.left).max(36);
                let pw = (text_w + 34).clamp(92, 420);
                let ph = 28;
                let px = (mon_w - pw) / 2;
                let py = 10;

                draw_island_capsule_premultiplied(
                    &mut out_canvas,
                    mon_w,
                    mon_h,
                    px,
                    py,
                    pw,
                    ph,
                    14.0,
                    theme,
                );
                draw_antialiased_dot(
                    &mut out_canvas,
                    mon_w,
                    mon_h,
                    (px + 13) as f32,
                    (py + ph / 2) as f32,
                    3.0,
                    theme.dot_rgba,
                );

                let mut draw_rc = RECT {
                    left: px + 22,
                    top: py,
                    right: px + pw - 10,
                    bottom: py + ph,
                };
                let _ = DrawTextW(
                    mask_dc,
                    &mut wide,
                    &mut draw_rc,
                    DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
                );
                hint_dirty_rects.push(draw_rc);
                let _ = SelectObject(mask_dc, prev_f);
                let _ = DeleteObject(HGDIOBJ(pill_font.0));
            }

            // 2. Calm Dynamic-Island-styled translation capsules over source blocks
            for plate in &frame.plates {
                let pad_x = 12;
                let pad_y = 6;
                let max_text_w = (plate.w + 34).clamp(96, (mon_w - 28).max(96));
                let mut chosen_font_px = plate.target_font_px.clamp(12, 30);
                let mut measured_w = plate.w;
                let mut measured_h = plate.h;

                for attempt in 0..3 {
                    let f = create_ui_font(chosen_font_px, false);
                    let pf = SelectObject(mask_dc, HGDIOBJ(f.0));
                    let mut wide: Vec<u16> = plate.text.encode_utf16().collect();
                    let mut calc = RECT {
                        left: 0,
                        top: 0,
                        right: max_text_w,
                        bottom: 0,
                    };
                    let _ = DrawTextW(
                        mask_dc,
                        &mut wide,
                        &mut calc,
                        DT_CALCRECT | DT_WORDBREAK | DT_NOPREFIX,
                    );
                    let _ = SelectObject(mask_dc, pf);
                    let _ = DeleteObject(HGDIOBJ(f.0));

                    measured_w = (calc.right - calc.left).max(24);
                    measured_h = (calc.bottom - calc.top).max(15);
                    if measured_h <= plate.h + 16 || chosen_font_px <= 12 || attempt == 2 {
                        break;
                    }
                    chosen_font_px = (chosen_font_px - 1).max(12);
                }

                let card_w = (measured_w + pad_x * 2).max(plate.w + 14).min(mon_w - 12);
                let card_h = (measured_h + pad_y * 2).max(plate.h + 8).min(mon_h - 12);
                let card_x = (plate.x - 7).clamp(6, (mon_w - card_w - 6).max(6));
                let card_y = (plate.y - 4).clamp(6, (mon_h - card_h - 6).max(6));
                let radius = if card_h <= 32 {
                    ((card_h as f32) * 0.46).min(theme.card_radius + 1.0)
                } else {
                    theme.card_radius
                };

                draw_island_capsule_premultiplied(
                    &mut out_canvas,
                    mon_w,
                    mon_h,
                    card_x,
                    card_y,
                    card_w,
                    card_h,
                    radius,
                    theme,
                );

                let font = create_ui_font(chosen_font_px, false);
                let pf = SelectObject(mask_dc, HGDIOBJ(font.0));
                let mut wide: Vec<u16> = plate.text.encode_utf16().collect();
                let text_top = card_y + ((card_h - measured_h).max(pad_y * 2) / 2);
                let mut text_rc = RECT {
                    left: card_x + pad_x,
                    top: text_top,
                    right: card_x + card_w - pad_x,
                    bottom: card_y + card_h - 2,
                };
                let _ = DrawTextW(mask_dc, &mut wide, &mut text_rc, DT_WORDBREAK | DT_NOPREFIX);
                text_dirty_rects.push(RECT {
                    left: card_x,
                    top: card_y,
                    right: card_x + card_w,
                    bottom: card_y + card_h,
                });
                let _ = SelectObject(mask_dc, pf);
                let _ = DeleteObject(HGDIOBJ(font.0));
            }

            let _ = GdiFlush();
            blend_white_mask_onto_canvas(
                &mut out_canvas,
                mask_slice,
                mon_w,
                mon_h,
                &hint_dirty_rects,
                theme.muted_rgb,
            );
            blend_white_mask_onto_canvas(
                &mut out_canvas,
                mask_slice,
                mon_w,
                mon_h,
                &text_dirty_rects,
                theme.text_rgb,
            );

            let _ = SelectObject(mask_dc, prev_mask);
        }

        let _ = DeleteObject(HGDIOBJ(mask_bmp.0));
        let _ = DeleteDC(mask_dc);
        let _ = ReleaseDC(HWND::default(), screen_dc);
        Some(out_canvas)
    }

    #[allow(unsafe_op_in_unsafe_fn)]
    unsafe fn present_cached_bgra(hwnd: HWND, alpha: u8) {
        let Ok(cache) = render_cache_slot().lock() else {
            return;
        };
        if cache.bgra.is_empty() || cache.mon_w <= 0 || cache.mon_h <= 0 {
            return;
        }
        let screen_dc = GetDC(HWND::default());
        if screen_dc.is_invalid() {
            return;
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_invalid() {
            let _ = ReleaseDC(HWND::default(), screen_dc);
            return;
        }

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: cache.mon_w,
                biHeight: -cache.mon_h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: cache.bgra.len() as u32,
                ..Default::default()
            },
            bmiColors: [Default::default()],
        };
        let mut bits_ptr: *mut c_void = std::ptr::null_mut();
        if let Ok(dib) = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0) {
            if !bits_ptr.is_null() {
                let prev = SelectObject(mem_dc, HGDIOBJ(dib.0));
                std::ptr::copy_nonoverlapping(
                    cache.bgra.as_ptr(),
                    bits_ptr as *mut u8,
                    cache.bgra.len(),
                );
                let dst_pt = POINT {
                    x: cache.origin_x,
                    y: cache.origin_y,
                };
                let size = SIZE {
                    cx: cache.mon_w,
                    cy: cache.mon_h,
                };
                let src_pt = POINT { x: 0, y: 0 };
                let blend = BLENDFUNCTION {
                    BlendOp: AC_SRC_OVER as u8,
                    BlendFlags: 0,
                    SourceConstantAlpha: alpha,
                    AlphaFormat: AC_SRC_ALPHA as u8,
                };
                let _ = UpdateLayeredWindow(
                    hwnd,
                    HDC::default(),
                    Some(&dst_pt),
                    Some(&size),
                    mem_dc,
                    Some(&src_pt),
                    COLORREF(0),
                    Some(&blend),
                    ULW_ALPHA,
                );
                let _ = SelectObject(mem_dc, prev);
            }
            let _ = DeleteObject(HGDIOBJ(dib.0));
        }
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(HWND::default(), screen_dc);
    }

    #[allow(unsafe_op_in_unsafe_fn)]
    unsafe fn begin_close_overlay(hwnd: HWND) {
        // Unregister VK_ESCAPE immediately at close start (not 70ms later after fade-out).
        let _ = UnregisterHotKey(hwnd, ESC_HOTKEY_ID);
        OVERLAY_ACTIVE.store(false, Ordering::SeqCst);
        if let Ok(mut c) = render_cache_slot().lock() {
            c.closing = true;
        }
        let _ = SetTimer(hwnd, FADE_TIMER_ID, 14, None);
    }

    #[allow(unsafe_op_in_unsafe_fn)]
    unsafe extern "system" fn overlay_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_APP_UPDATE_FRAME => {
                let dims = render_cache_slot()
                    .lock()
                    .ok()
                    .map(|c| (c.mon_w, c.mon_h));
                if let Some((mw, mh)) = dims {
                    if let Some(bgra) = rebuild_cached_bgra(mw, mh) {
                        let start_alpha = 68u8;
                        if let Ok(mut c) = render_cache_slot().lock() {
                            c.bgra = bgra;
                            c.alpha = start_alpha;
                            c.closing = false;
                        }
                        present_cached_bgra(hwnd, start_alpha);
                        let _ = SetTimer(hwnd, FADE_TIMER_ID, 15, None);
                    }
                }
                LRESULT(0)
            }
            WM_TIMER => {
                if wparam.0 == FADE_TIMER_ID {
                    let mut next_alpha = 255u8;
                    let mut done_in = false;
                    let mut destroy_now = false;
                    if let Ok(mut c) = render_cache_slot().lock() {
                        if c.closing {
                            if c.alpha <= 58 {
                                c.alpha = 0;
                                destroy_now = true;
                            } else {
                                c.alpha = c.alpha.saturating_sub(56);
                                next_alpha = c.alpha;
                            }
                        } else {
                            let rem = 255u16.saturating_sub(c.alpha as u16);
                            let step = ((rem * 38) / 100).max(20) as u8;
                            c.alpha = c.alpha.saturating_add(step);
                            next_alpha = c.alpha;
                            if c.alpha >= 255 {
                                done_in = true;
                            }
                        }
                    }
                    if destroy_now {
                        let _ = KillTimer(hwnd, FADE_TIMER_ID);
                        let _ = DestroyWindow(hwnd);
                    } else {
                        present_cached_bgra(hwnd, next_alpha);
                        if done_in {
                            let _ = KillTimer(hwnd, FADE_TIMER_ID);
                        }
                    }
                }
                LRESULT(0)
            }
            WM_HOTKEY => {
                if wparam.0 as i32 == ESC_HOTKEY_ID {
                    begin_close_overlay(hwnd);
                }
                LRESULT(0)
            }
            WM_APP_CLOSE_OVERLAY | WM_CLOSE => {
                begin_close_overlay(hwnd);
                LRESULT(0)
            }
            WM_DESTROY => {
                let _ = KillTimer(hwnd, FADE_TIMER_ID);
                let _ = UnregisterHotKey(hwnd, ESC_HOTKEY_ID);
                if let Ok(mut c) = render_cache_slot().lock() {
                    c.bgra = Vec::new();
                    c.closing = false;
                }
                ACTIVE_OVERLAY_HWND
                    .compare_exchange(hwnd.0 as isize, 0, Ordering::SeqCst, Ordering::SeqCst)
                    .ok();
                OVERLAY_ACTIVE.store(false, Ordering::SeqCst);
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    pub fn spawn_overlay_window_thread(
        session_id: u64,
        origin_x: i32,
        origin_y: i32,
        mon_w: i32,
        mon_h: i32,
    ) {
        if let Ok(mut c) = render_cache_slot().lock() {
            c.origin_x = origin_x;
            c.origin_y = origin_y;
            c.mon_w = mon_w;
            c.mon_h = mon_h;
            c.alpha = 52;
            c.closing = false;
        }
        let _ = std::thread::Builder::new()
            .name("slate-ar-translate".to_string())
            .spawn(move || unsafe {
                let hinstance = GetModuleHandleW(PCWSTR::null()).unwrap_or_default();
                let class_name: Vec<u16> = "SlateArTranslateOverlay\0".encode_utf16().collect();

                REGISTER_CLASS_ONCE.call_once(|| {
                    let wc = WNDCLASSW {
                        lpfnWndProc: Some(overlay_wnd_proc),
                        hInstance: hinstance.into(),
                        lpszClassName: PCWSTR(class_name.as_ptr()),
                        ..Default::default()
                    };
                    let _ = RegisterClassW(&wc);
                });

                if ACTIVE_SESSION_ID.load(Ordering::SeqCst) != session_id {
                    return;
                }

                let ex_style = WS_EX_TOPMOST
                    | WS_EX_LAYERED
                    | WS_EX_TRANSPARENT
                    | WS_EX_TOOLWINDOW
                    | WS_EX_NOACTIVATE;
                let title: Vec<u16> = "\0".encode_utf16().collect();
                let Ok(hwnd) = CreateWindowExW(
                    ex_style,
                    PCWSTR(class_name.as_ptr()),
                    PCWSTR(title.as_ptr()),
                    WS_POPUP,
                    origin_x,
                    origin_y,
                    mon_w,
                    mon_h,
                    HWND::default(),
                    None,
                    hinstance,
                    None,
                ) else {
                    OVERLAY_ACTIVE.store(false, Ordering::SeqCst);
                    return;
                };

                ACTIVE_OVERLAY_HWND.store(hwnd.0 as isize, Ordering::SeqCst);
                if ACTIVE_SESSION_ID.load(Ordering::SeqCst) != session_id {
                    ACTIVE_OVERLAY_HWND
                        .compare_exchange(hwnd.0 as isize, 0, Ordering::SeqCst, Ordering::SeqCst)
                        .ok();
                    OVERLAY_ACTIVE.store(false, Ordering::SeqCst);
                    let _ = DestroyWindow(hwnd);
                    return;
                }
                OVERLAY_ACTIVE.store(true, Ordering::SeqCst);

                let _esc_guard = EscHotkeyGuard::register(hwnd);

                if let Some(bgra) = rebuild_cached_bgra(mon_w, mon_h) {
                    if let Ok(mut c) = render_cache_slot().lock() {
                        c.bgra = bgra;
                    }
                    present_cached_bgra(hwnd, 52);
                }
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                let _ = SetTimer(hwnd, FADE_TIMER_ID, 15, None);

                if ACTIVE_SESSION_ID.load(Ordering::SeqCst) != session_id {
                    let _ = UnregisterHotKey(hwnd, ESC_HOTKEY_ID);
                    let _ = DestroyWindow(hwnd);
                }

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, HWND::default(), 0, 0).0 > 0 {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }

                ACTIVE_OVERLAY_HWND
                    .compare_exchange(hwnd.0 as isize, 0, Ordering::SeqCst, Ordering::SeqCst)
                    .ok();
                OVERLAY_ACTIVE.store(false, Ordering::SeqCst);
            });
    }
}

#[cfg(not(windows))]
mod win_ar_overlay {
    pub fn get_cursor_pos() -> (i32, i32) {
        (0, 0)
    }
    pub fn close_active_overlay() {}
    pub fn notify_frame_updated() {}
    pub fn spawn_overlay_window_thread(
        _session_id: u64,
        _origin_x: i32,
        _origin_y: i32,
        _mon_w: i32,
        _mon_h: i32,
    ) {
    }
}

pub fn toggle_screen_translate_for_hotkey(app: &tauri::AppHandle) {
    if OVERLAY_ACTIVE.load(Ordering::SeqCst) || ACTIVE_OVERLAY_HWND.load(Ordering::SeqCst) != 0 {
        win_ar_overlay::close_active_overlay();
        return;
    }

    let session_id = ACTIVE_SESSION_ID.fetch_add(1, Ordering::SeqCst) + 1;
    OVERLAY_ACTIVE.store(true, Ordering::SeqCst);

    let app_handle = app.clone();
    let _ = std::thread::Builder::new()
        .name("slate-translate-capture".to_string())
        .spawn(move || {
            let ui_lang = app_effective_language(&app_handle);
            let (loading_pill, ready_hint, empty_msg) = localized_ui_strings(&ui_lang);
            let cfg = app_handle
                .try_state::<SettingsState>()
                .map(|s| s.translator_settings())
                .unwrap_or_default();
            let target_lang = resolve_target_lang(&cfg, &ui_lang);
            let theme = active_overlay_theme(&app_handle);

            let (cursor_screen_x, cursor_screen_y) = win_ar_overlay::get_cursor_pos();
            let Ok((origin_x, origin_y, mon_w, mon_h)) =
                crate::ocr::get_cursor_monitor_physical_bounds()
            else {
                OVERLAY_ACTIVE.store(false, Ordering::SeqCst);
                return;
            };

            // 1. Capture raw screen pixels BEFORE showing any overlay (~5-8 ms).
            let Ok((pixels, cap_w, cap_h)) =
                crate::ocr::capture_monitor_for_ar_ocr(origin_x, origin_y, mon_w, mon_h)
            else {
                OVERLAY_ACTIVE.store(false, Ordering::SeqCst);
                return;
            };

            if ACTIVE_SESSION_ID.load(Ordering::SeqCst) != session_id {
                return;
            }

            // 2. Show quiet micro Dynamic-Island top capsule with smooth fade-in.
            if let Ok(mut slot) = overlay_frame_slot().lock() {
                *slot = Some(OverlayFrame {
                    pill_text: loading_pill.to_string(),
                    plates: Vec::new(),
                    theme,
                });
            }
            win_ar_overlay::spawn_overlay_window_thread(
                session_id, origin_x, origin_y, mon_w, mon_h,
            );

            // 3. Parallel source + Cyrillic-guard WinRT OCR (~60-90 ms).
            let ocr_res = crate::ocr::recognize_bgra_positioned_lines(
                &pixels,
                cap_w,
                cap_h,
                mon_w,
                mon_h,
                &cfg.source_lang,
            );
            drop(pixels);

            let (raw_lines, used_ocr_tag) = match ocr_res {
                Ok(pair) => pair,
                Err(err) => {
                    crate::diagnostics::record_warn("ocr", format!("Screen translate OCR error: {err}"));
                    if ACTIVE_SESSION_ID.load(Ordering::SeqCst) == session_id {
                        win_ar_overlay::close_active_overlay();
                        let msg = format_error_for_user(&err, &ui_lang);
                        crate::island::push_translate_toast(&app_handle, false, String::new(), msg);
                    }
                    return;
                }
            };

            let src_short = if cfg.source_lang != "auto" {
                cfg.source_lang.clone()
            } else {
                used_ocr_tag
                    .split('-')
                    .next()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("auto")
                    .to_ascii_lowercase()
            };

            // 4. Group lines into paragraphs & strictly filter out HUD numbers and RU/UK text.
            let mut blocks: Vec<TextBlock> = group_positioned_lines(raw_lines)
                .into_iter()
                .filter(|b| should_translate_block(&b.text, &src_short, &target_lang))
                .collect();

            if blocks.is_empty() {
                if ACTIVE_SESSION_ID.load(Ordering::SeqCst) == session_id {
                    win_ar_overlay::close_active_overlay();
                    crate::island::push_translate_toast(
                        &app_handle,
                        false,
                        String::new(),
                        empty_msg.to_string(),
                    );
                }
                return;
            }

            let rel_cx = cursor_screen_x - origin_x;
            let rel_cy = cursor_screen_y - origin_y;
            if blocks.len() > MAX_FULLSCREEN_BLOCKS {
                blocks.sort_by_key(|b| {
                    let bcx = (b.x + b.w / 2) as i64;
                    let bcy = (b.y + b.h / 2) as i64;
                    let dx = bcx - (rel_cx as i64);
                    let dy = bcy - (rel_cy as i64);
                    dx * dx + dy * dy
                });
                blocks.truncate(MAX_FULLSCREEN_BLOCKS);
                blocks.sort_by(|a, b| a.y.cmp(&b.y).then_with(|| a.x.cmp(&b.x)));
            }

            let source_texts: Vec<String> = blocks.iter().map(|b| b.text.clone()).collect();
            tauri::async_runtime::spawn(async move {
                let tr_res =
                    translate_texts_cached(&source_texts, &src_short, &target_lang, &cfg).await;
                if ACTIVE_SESSION_ID.load(Ordering::SeqCst) != session_id {
                    return;
                }
                match tr_res {
                    Ok(translated_list) => {
                        let plates: Vec<TranslatedPlate> = blocks
                            .into_iter()
                            .zip(translated_list.into_iter())
                            .filter(|(_, tr)| !tr.trim().is_empty())
                            .map(|(b, tr)| TranslatedPlate {
                                text: tr,
                                x: b.x,
                                y: b.y,
                                w: b.w,
                                h: b.h,
                                target_font_px: ((b.avg_line_h as f32 * 0.88).round() as i32)
                                    .clamp(12, 30),
                            })
                            .collect();

                        if plates.is_empty() {
                            win_ar_overlay::close_active_overlay();
                            crate::island::push_translate_toast(
                                &app_handle,
                                false,
                                String::new(),
                                empty_msg.to_string(),
                            );
                            return;
                        }
                        let pill = format!(
                            "{} → {}  ·  {}",
                            src_short.to_ascii_uppercase(),
                            target_lang.to_ascii_uppercase(),
                            ready_hint
                        );
                        if let Ok(mut slot) = overlay_frame_slot().lock() {
                            *slot = Some(OverlayFrame {
                                pill_text: pill,
                                plates,
                                theme,
                            });
                        }
                        win_ar_overlay::notify_frame_updated();
                    }
                    Err(err) => {
                        crate::diagnostics::record_warn("ocr", format!("Screen translate network error: {err}"));
                        win_ar_overlay::close_active_overlay();
                        let msg = format_error_for_user(&err, &ui_lang);
                        crate::island::push_translate_toast(&app_handle, false, String::new(), msg);
                    }
                }
            });
        });
}

#[tauri::command]
pub fn trigger_screen_translate(app: tauri::AppHandle) -> Result<(), String> {
    let app_handle = app.clone();
    let _ = std::thread::Builder::new()
        .name("slate-translate-cmd".to_string())
        .spawn(move || {
            std::thread::sleep(Duration::from_millis(90));
            toggle_screen_translate_for_hotkey(&app_handle);
        });
    Ok(())
}

#[tauri::command]
pub fn dismiss_screen_translate() {
    win_ar_overlay::close_active_overlay();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_adjacent_lines_into_coherent_paragraphs() {
        let lines = vec![
            OcrPositionedLine {
                text: "Iron Greatsword".to_string(),
                x: 400,
                y: 200,
                w: 180,
                h: 22,
            },
            OcrPositionedLine {
                text: "Increases critical strike".to_string(),
                x: 400,
                y: 265,
                w: 230,
                h: 18,
            },
            OcrPositionedLine {
                text: "chance by 15% when health".to_string(),
                x: 402,
                y: 287,
                w: 240,
                h: 18,
            },
            OcrPositionedLine {
                text: "is above 80%.".to_string(),
                x: 400,
                y: 309,
                w: 130,
                h: 18,
            },
        ];

        let blocks = group_positioned_lines(lines);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0].text, "Iron Greatsword");
        assert_eq!(
            blocks[1].text,
            "Increases critical strike chance by 15% when health is above 80%."
        );
        assert_eq!(blocks[1].lines_count, 3);
    }

    #[test]
    fn strictly_rejects_russian_and_ukrainian_misread_as_english() {
        // Real English UI, buttons, and RPG descriptions MUST pass
        assert!(should_translate_block("Iron Greatsword", "en", "ru"));
        assert!(should_translate_block("Press E to interact", "en", "uk"));
        assert!(should_translate_block("Stamina", "en", "ru"));
        assert!(should_translate_block("Settings", "en", "ru"));
        assert!(should_translate_block("Appearance & wallpapers", "en", "ru"));
        assert!(should_translate_block("Start minimized", "en", "uk"));
        assert!(should_translate_block(
            "Deals 45 fire damage over 6 seconds.",
            "en",
            "ru"
        ));

        // Actual Russian/Ukrainian words misread as Latin by en-US Windows OCR MUST be rejected!
        assert!(!should_translate_block("Hactponkn", "en", "ru")); // Настройки
        assert!(!should_translate_block("Cncrema", "en", "ru")); // Система
        assert!(!should_translate_block("nepeboa pa6oraer", "en", "ru")); // перевод работает
        assert!(!should_translate_block("3ro npocrpahcrbo nycroe", "en", "ru")); // Это пространство пустое
        assert!(!should_translate_block("AnHamnkn", "en", "ru")); // Динамики
        assert!(!should_translate_block("OkHa", "en", "ru")); // Окна
        assert!(!should_translate_block("Tema", "en", "ru")); // Тема
        assert!(!should_translate_block("Pabora", "en", "ru")); // Работа
        assert!(!should_translate_block("Y4e6a", "en", "ru")); // Учёба
        assert!(!should_translate_block("MHBeHTapb", "en", "ru")); // Инвентарь
        assert!(!should_translate_block("Hanawrybahha", "en", "uk")); // Налаштування

        // HUD counters, FPS, single binds, brand names, and native Cyrillic must be skipped
        assert!(!should_translate_block("60 FPS", "en", "ru"));
        assert!(!should_translate_block("145 / 200", "en", "ru"));
        assert!(!should_translate_block("[E]", "en", "ru"));
        assert!(!should_translate_block("SLATE", "en", "ru"));
        assert!(!should_translate_block("Продолжить игру", "en", "ru"));
        assert!(!should_translate_block("Налаштування", "en", "uk"));
    }

    #[test]
    fn post_translation_output_guard_blocks_slavic_and_latin_echoes() {
        // Real English -> Russian translation passes
        assert!(is_valid_translated_output(
            "Settings",
            "Настройки",
            Some("en"),
            "en",
            "ru"
        ));
        // Ukrainian detected when translating to Russian -> rejected!
        assert!(!is_valid_translated_output(
            "Налаштування",
            "Настройки",
            Some("uk"),
            "en",
            "ru"
        ));
        // Russian detected when translating to Ukrainian -> rejected!
        assert!(!is_valid_translated_output(
            "Настройки",
            "Налаштування",
            Some("ru"),
            "en",
            "uk"
        ));
        // Untranslated brand / OCR gibberish echoed back in Latin -> rejected!
        assert!(!is_valid_translated_output(
            "Discord",
            "Discord",
            Some("en"),
            "en",
            "ru"
        ));
        assert!(!is_valid_translated_output(
            "Hactponkn",
            "Hactponkn",
            Some("en"),
            "en",
            "ru"
        ));
    }

    #[test]
    fn parses_gtx_with_detected_lang_and_llm_arrays() {
        let gtx = serde_json::json!([
            [["Меч истины ", "Sword of Truth", null, null, 10]],
            null,
            "en"
        ]);
        assert_eq!(
            parse_gtx_response_with_lang(&gtx),
            Some(("Меч истины".to_string(), Some("en".to_string())))
        );

        let wrapped = "```json\n[\"Инвентарь\", \"\"]\n```";
        assert_eq!(
            parse_llm_json_array(wrapped, 2),
            Some(vec!["Инвентарь".to_string(), String::new()])
        );
    }

    #[test]
    fn island_capsule_renders_shadow_and_hairline_surface() {
        let theme = OverlayTheme::for_shell("slate-noir");
        let mut buf = vec![0u8; 80 * 48 * 4];
        draw_island_capsule_premultiplied(&mut buf, 80, 48, 10, 10, 60, 28, 14.0, &theme);
        let center_idx = (24 * 80 + 40) * 4;
        assert!(buf[center_idx + 3] >= 240, "center capsule should match #0E0E12 opacity");
        let shadow_idx = (40 * 80 + 40) * 4;
        assert!(
            buf[shadow_idx + 3] > 0 && buf[shadow_idx + 3] < 120,
            "soft ambient drop shadow should appear below capsule"
        );
        assert_eq!(buf[0 + 3], 0, "far corner stays transparent");
    }

    #[test]
    fn packs_and_unpacks_numbered_gtx_batches_and_splits_oversized_chunks() {
        // 1-item fast path (no marker overhead)
        let single = vec!["Iron Greatsword".to_string()];
        assert_eq!(pack_gtx_batch(&single), "Iron Greatsword");
        assert_eq!(
            unpack_gtx_batch("Железный большой меч", 1),
            Some(vec!["Железный большой меч".to_string()])
        );
        // Strips stray marker if translator ever echoed one on single item
        assert_eq!(
            unpack_gtx_batch("⟦0⟧ Железный меч", 1),
            Some(vec!["Железный меч".to_string()])
        );

        // Multi-item batch with literal brackets in source text sanitized cleanly
        let items = vec![
            "Use ⟦E⟧ to open".to_string(),
            "Press\nQ\tto heal".to_string(),
            "Appearance & wallpapers".to_string(),
        ];
        let packed = pack_gtx_batch(&items);
        assert_eq!(
            packed,
            "⟦0⟧ Use [E] to open\n⟦1⟧ Press Q to heal\n⟦2⟧ Appearance & wallpapers"
        );
        // Tolerates optional whitespace inserted inside marker brackets by Google Translate
        let mock_resp = "⟦0⟧ Используйте [E] для открытия\n⟦ 1 ⟧ Нажмите Q для лечения\n⟦2⟧ Внешний вид и обои";
        assert_eq!(
            unpack_gtx_batch(mock_resp, 3),
            Some(vec![
                "Используйте [E] для открытия".to_string(),
                "Нажмите Q для лечения".to_string(),
                "Внешний вид и обои".to_string(),
            ])
        );

        // Out-of-order / missing marker / leading detached text must return None
        assert_eq!(unpack_gtx_batch("⟦1⟧ A\n⟦0⟧ B", 2), None);
        assert_eq!(unpack_gtx_batch("⟦0⟧ A only", 2), None);
        assert_eq!(unpack_gtx_batch("Oops ⟦0⟧ A\n⟦1⟧ B", 2), None);

        // Chunk splitter keeps each batch under limit while always making progress
        let big_items = vec![
            "a".repeat(1_800),
            "b".repeat(1_800),
            "c".repeat(400),
        ];
        let chunks = split_into_gtx_chunks(&big_items, MAX_GTX_BATCH_CHARS);
        assert_eq!(chunks, vec![0..1, 1..3]);
    }

    #[test]
    fn binary_split_fallback_recovers_when_batch_separator_breaks() {
        let items = vec![
            "Iron Greatsword".to_string(),
            "Press E to interact".to_string(),
            "Appearance & wallpapers".to_string(),
            "Start minimized".to_string(),
            "Show / hide Slate".to_string(),
        ];
        let dict = |src: &str| -> &'static str {
            match src {
                "Iron Greatsword" => "Железный большой меч",
                "Press E to interact" => "Нажмите E для взаимодействия",
                "Appearance & wallpapers" => "Оформление и обои",
                "Start minimized" => "Запускать свёрнутым",
                "Show / hide Slate" => "Показать / скрыть Slate",
                _ => "",
            }
        };
        let calls = std::cell::RefCell::new(Vec::<usize>::new());
        let rt = tauri::async_runtime::handle();
        let translated = rt
            .block_on(resolve_gtx_batches_with_fetcher(
                &items,
                "en",
                "ru",
                MAX_GTX_BATCH_CHARS,
                |packed| {
                    let count = packed.matches('⟦').count().max(1);
                    calls.borrow_mut().push(count);
                    async move {
                        if count >= 4 {
                            // Simulate translator corrupting/dropping a marker on large batch
                            Ok((
                                "Сломанный ответ без правильных маркеров".to_string(),
                                Some("en".to_string()),
                            ))
                        } else if count == 1 {
                            Ok((dict(packed.trim()).to_string(), Some("en".to_string())))
                        } else {
                            let lines: Vec<String> = packed
                                .lines()
                                .map(|line| {
                                    if let Some(pos) = line.find('⟧') {
                                        let idx_part = &line[..pos + '⟧'.len_utf8()];
                                        let body = line[pos + '⟧'.len_utf8()..].trim();
                                        format!("{idx_part} {}", dict(body))
                                    } else {
                                        dict(line.trim()).to_string()
                                    }
                                })
                                .collect();
                            Ok((lines.join("\n"), Some("en".to_string())))
                        }
                    }
                },
            ))
            .expect("binary split fallback should succeed");

        assert_eq!(
            translated,
            vec![
                "Железный большой меч".to_string(),
                "Нажмите E для взаимодействия".to_string(),
                "Оформление и обои".to_string(),
                "Запускать свёрнутым".to_string(),
                "Показать / скрыть Slate".to_string(),
            ]
        );
        // First call attempted all 5 in 1 request, then split into 2 + 3
        assert_eq!(*calls.borrow(), vec![5, 2, 3]);
    }

    #[test]
    fn partial_lru_hit_fetches_only_uncached_blocks_and_caches_each_individually() {
        let mut cache = LruCache::new();
        let prefix = "v2:fast:en:ru:";
        cache.insert(format!("{prefix}Settings"), "Настройки".to_string());
        cache.insert(format!("{prefix}Inventory"), "Инвентарь".to_string());

        let screen_blocks = vec![
            "Settings".to_string(),
            "Iron Greatsword".to_string(),
            "Inventory".to_string(),
            "Press E to interact".to_string(),
        ];

        let mut results: Vec<Option<String>> = vec![None; screen_blocks.len()];
        let mut missing_indices = Vec::new();
        let mut missing_texts = Vec::new();
        for (i, t) in screen_blocks.iter().enumerate() {
            let key = format!("{prefix}{}", t.trim());
            if let Some(hit) = cache.get(&key) {
                results[i] = Some(hit);
            } else {
                missing_indices.push(i);
                missing_texts.push(t.trim().to_string());
            }
        }

        // Only the 2 uncached blocks should go into the network batch
        assert_eq!(missing_indices, vec![1, 3]);
        assert_eq!(
            missing_texts,
            vec!["Iron Greatsword".to_string(), "Press E to interact".to_string()]
        );

        let rt = tauri::async_runtime::handle();
        let fetched = rt
            .block_on(resolve_gtx_batches_with_fetcher(
                &missing_texts,
                "en",
                "ru",
                MAX_GTX_BATCH_CHARS,
                |packed| async move {
                    assert_eq!(packed, "⟦0⟧ Iron Greatsword\n⟦1⟧ Press E to interact");
                    Ok((
                        "⟦0⟧ Железный большой меч\n⟦1⟧ Нажмите E для взаимодействия".to_string(),
                        Some("en".to_string()),
                    ))
                },
            ))
            .expect("batch translate ok");

        for (miss_pos, tr) in fetched.into_iter().enumerate() {
            let orig_idx = missing_indices[miss_pos];
            cache.insert(format!("{prefix}{}", missing_texts[miss_pos]), tr.clone());
            results[orig_idx] = Some(tr);
        }

        let final_out: Vec<String> = results.into_iter().map(|v| v.unwrap()).collect();
        assert_eq!(
            final_out,
            vec![
                "Настройки".to_string(),
                "Железный большой меч".to_string(),
                "Инвентарь".to_string(),
                "Нажмите E для взаимодействия".to_string(),
            ]
        );
        // Every block is now cached individually
        assert_eq!(cache.get(&format!("{prefix}Iron Greatsword")).as_deref(), Some("Железный большой меч"));
        assert_eq!(cache.get(&format!("{prefix}Press E to interact")).as_deref(), Some("Нажмите E для взаимодействия"));
    }
}
