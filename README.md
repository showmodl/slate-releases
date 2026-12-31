<div align="center">
  <img src="app-icon.png" width="84" height="84" alt="Slate icon" />
  <h1>Slate</h1>
  <p><strong>Fast command center and modular workspace hub for Windows 11 — without replacing the taskbar.</strong></p>

  <p>
    <img src="https://img.shields.io/badge/Windows-11-0078D4?style=flat-square&logo=windows11&logoColor=white" alt="Windows 11" />
    <img src="https://img.shields.io/badge/Tauri-v2-24C8DB?style=flat-square&logo=tauri&logoColor=white" alt="Tauri v2" />
    <img src="https://img.shields.io/badge/Rust-2024-DEA584?style=flat-square&logo=rust&logoColor=black" alt="Rust 2024" />
    <img src="https://img.shields.io/badge/Version-3.0.0-6366F1?style=flat-square" alt="Version 3.0.0" />
    <img src="https://img.shields.io/badge/Idle%20CPU-0%25-10B981?style=flat-square" alt="0% Idle CPU" />
    <img src="https://img.shields.io/badge/Sync-Local--First-8B5CF6?style=flat-square" alt="Local-First" />
  </p>

  <p>
    <a href="https://github.com/showmodl/slate-releases/releases/latest"><strong>Download Latest Release</strong></a>
    &nbsp;&middot;&nbsp;
    <a href="#core-capabilities">Features</a>
    &nbsp;&middot;&nbsp;
    <a href="#surface-engine--4-visual-shells">Surface Engine</a>
    &nbsp;&middot;&nbsp;
    <a href="#default-global-shortcuts">Shortcuts</a>
    &nbsp;&middot;&nbsp;
    <a href="#build-from-source">Build from Source</a>
  </p>
</div>

<p align="center">
  <img src="docs/branding/hero-banner.png" alt="Slate — Command Center & Modular Hub for Windows 11" width="100%" />
</p>

---

## Why Slate?

Most desktop hubs either replace your Windows shell (breaking taskbar muscle memory and risking hidden windows on crash) or ship as heavy Electron monoliths that idle at hundreds of megabytes of RAM. **Slate v3.0.0** takes a different path:

- **Works with Windows 11, never against it** — keeps your native taskbar intact while solving `Alt + Tab` chaos with an instant MRU switcher, 1-click split tiling, a focus-aware Pocket Window, and per-space Window Scenes.
- **0% Idle CPU & WebView2 Deep Sleep** — event-driven Win32 `SetWinEventHook` window tracking (zero polling loops), native WebView2 power saving in the tray, and lightweight Rust background alarms for Pomodoro, deadlines, and habits.
- **0 MB on-demand utilities** — heavy single-use tools (**Drop Studio**, **Image Converter**, **PDF Tools**) open as lazy modals and release their DOM/resources completely when closed.
- **100% Local-First** — crash-safe atomic `slate-data.json`, automatic 7-day daily backups, and folder sync via OneDrive, Google Drive, or Syncthing. Zero accounts, zero cloud servers, zero telemetry.

---

## Core Capabilities

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Command Center (<code>Alt + Space</code>)</h3>
      <p>
        Instant MRU live window switcher with <strong>All / Windows / Commands</strong> scope filters,
        visual snap controls on every window row (<strong>Left 50%</strong> <code>Alt + &larr;</code>,
        <strong>Right 50%</strong> <code>Alt + &rarr;</code>, <strong>50/50 Pair</strong> <code>Shift + Enter</code>,
        <strong>Maximize</strong> <code>Alt + &uarr;</code>), draggable window with saved position,
        all-drives local file search with native drag-out, calculator &amp; unit converter, text snippets, and QR bridge.
      </p>
    </td>
    <td width="50%" valign="top">
      <h3>1-Click Space Scenes &amp; Pocket Window</h3>
      <p>
        <strong>Unified Scene button</strong> in the top bar captures open windows plus autorun apps/URLs for each space,
        restoring your exact layout in one click with clean Z-order and keyboard focus.<br /><br />
        <strong>Pocket Window (<code>Alt + Q</code>)</strong> pins any app (chat, terminal, docs) to a smart focus-aware toggle
        that lifts or minimizes cleanly while remembering your previous window.
      </p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Dynamic Island (<code>Alt + M</code>)</h3>
      <p>
        Compact floating capsule over any app or fullscreen game: live media controls, per-app Windows volume mixer,
        output device switcher, Windows Notification Center with batch skip and auto-dismiss when focusing the chat,
        global microphone mute (<code>Alt + Shift + M</code>), and Keep Awake timer.
      </p>
    </td>
    <td width="50%" valign="top">
      <h3>Quick Tool Modals &amp; Clipboard (<code>Alt + V</code>)</h3>
      <p>
        Launch <strong>Drop Studio</strong> (LAN Wi-Fi QR file/text transfer), <strong>Image Converter</strong>
        (batch WebP/AVIF/PNG/JPG/ICO/SVG, resize, EXIF strip, clipboard paste), and <strong>PDF Tools</strong>
        (merge, split, extract) on demand from <code>Alt + Space</code> or the top bar.<br /><br />
        Dedicated <strong>Clipboard History (<code>Alt + V</code>)</strong> with auto-paste, pinning, image previews, OCR, and QR export.
      </p>
    </td>
  </tr>
</table>

---

## Surface Engine — 4 Visual Shells

Switch the visual identity of Slate globally or per individual space — synchronized across the main canvas, Command Center, and Dynamic Island:

| Shell | Aesthetic | Best For |
| :--- | :--- | :--- |
| **Slate Noir** | Deep OLED obsidian surfaces with crisp hairline borders | Minimal distraction, OLED displays, dark setups |
| **Material You** | Soft rounded tonal cards with adaptive wallpaper-derived accent palette | Expressive color-matched desktops |
| **Native Fluent** | Windows 11 glass aesthetics designed to blend seamlessly with the OS | Native Windows 11 look &amp; feel |
| **Soft Paper** | Calm warm-parchment daylight palette across UI, Island, and modals | Bright rooms, daytime reading &amp; low glare |

---

## Modular Spaces & Built-in Utilities

Create unlimited custom spaces in the bottom dock (drag to reorder, `Ctrl + 1..9` to switch, per-space wallpapers and scenes). The streamlined two-tier widget drawer keeps your workspace focused:

<details open>
  <summary><strong>Core Canvas Widgets</strong> (6 everyday modules)</summary>
  <ul>
    <li><strong>Notepad</strong> — multi-tab rich/Markdown notes with live search, checklists, and always-on-top pinned sticky windows.</li>
    <li><strong>Shelf</strong> — drag-and-drop stash for files, folders, and quick links across spaces.</li>
    <li><strong>Apps Launcher</strong> — per-space Start Menu &amp; custom program shortcuts.</li>
    <li><strong>Checklist</strong> — fast daily task lists with progress tracking.</li>
    <li><strong>Pomodoro</strong> — focus timer with Rust-backed background alarms and Dynamic Island finish notifications.</li>
    <li><strong>Web Block &amp; AI Side Panel</strong> — multi-tab embedded sites with zoom/auto-refresh plus slide-out Cloud &amp; Local LM Studio AI panel (<code>Alt + Shift + A</code>).</li>
  </ul>
</details>

<details>
  <summary><strong>Planning, Productivity &amp; Screen Utilities</strong></summary>
  <ul>
    <li><strong>Planning widgets (collapsed by default)</strong> — Habit Tracker (streaks, heatmaps, freeze days, reminders), Weekly Schedule, Deadlines, Link Library, Today Hub, and PC Resource Monitor.</li>
    <li><strong>Games Library</strong> — unified Steam, Epic Games Launcher (v1 &amp; v2), and custom local-folder game scanner with automatic vertical cover matching.</li>
    <li><strong>Screen Tools</strong> — offline Windows Screen OCR (<code>Alt + Shift + T</code>), floating Screen Pin snapshots (<code>Alt + Shift + P</code>), and Color Picker + Pixel Ruler (<code>Alt + Shift + C</code>).</li>
    <li><strong>PC Power Timer</strong> — scheduled shutdown, restart, or sleep with snooze/cancel controls in Dynamic Island.</li>
  </ul>
</details>

---

## Local-First Storage & Built-in Diagnostics

- **Atomic persistence** — all module data is saved to a crash-safe, atomically written `slate-data.json`.
- **7-day auto-backups** — automatic daily snapshots with 1-click preview and restore in **Settings**.
- **Zero-server sync** — point Slate's data folder at OneDrive, Google Drive, Dropbox, or Syncthing.
- **Built-in Diagnostics** — inspect WebView2 version, per-component RAM breakdown, hotkey conflict status, audio endpoints, and export anonymized diagnostic reports directly from Settings.

---

## Default Global Shortcuts

Every shortcut can be customized or disabled in **Settings &rarr; Hotkeys**:

| Shortcut | Action |
| :--- | :--- |
| `Ctrl + Alt + S` | Show / hide Slate |
| `Alt + Space` | Open Command Center (live windows, layouts, files, commands) |
| `Alt + V` | Open Clipboard History directly |
| `Alt + Q` | Toggle Pocket Window |
| `Alt + M` | Toggle Dynamic Island |
| `Alt + Shift + M` | Toggle global microphone mute |
| `Alt + Shift + A` | Toggle AI side panel |
| `Alt + Shift + T` | Screen OCR text capture |
| `Alt + Shift + P` | Pin screen region |
| `Alt + Shift + C` | Color Picker &amp; Pixel Ruler |

---

## Installation

Download the latest Windows 11 **Installer** (`.msi` / `.exe`) or **Portable Archive** (`.zip`) from the [Releases page](https://github.com/showmodl/slate-releases/releases/latest).

- **Portable mode** — extract the `.zip` archive anywhere and launch `slate.exe` with no installation required.
- **Integrity check** — every release ships with `SHA256SUMS.txt` so you can verify downloads via `Get-FileHash`.
- **Winget manifest** — community package manifests are maintained in [`packaging/winget/`](packaging/winget/README.md).
- **Requirements** — Windows 11 (x64) with Microsoft Edge WebView2 Runtime (preinstalled on Windows 11).

---

## Build from Source

Built with **Tauri v2**, **Rust 2024**, **Vanilla HTML/CSS/ES Modules** (zero JS bundler), and **Microsoft Edge WebView2**.

```powershell
# 1. Install Tauri CLI dependencies
npm install

# 2. Run in development mode
npm run tauri dev

# 3. Run Rust unit tests (243 tests)
cd src-tauri
cargo test --lib

# 4. Build release installer, portable .zip, latest.json & SHA256SUMS.txt
cd ..
powershell -ExecutionPolicy Bypass -File scripts/build-release.ps1
```

---

<div align="center">
  <p>Made for calm, fast focus on Windows 11 &middot; <a href="https://github.com/showmodl/slate-releases/releases/latest">Download Slate v3.0.0</a></p>
</div>
