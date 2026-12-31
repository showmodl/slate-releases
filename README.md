# Slate

Fast command center and modular workspace hub for Windows 11, built with Rust and Tauri v2 — without replacing the Windows taskbar.

![Windows 11](https://img.shields.io/badge/Windows-11-0078D4?style=flat-square)
![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?style=flat-square)
![Rust 2024](https://img.shields.io/badge/Rust-2024-DEA584?style=flat-square)
![Version](https://img.shields.io/badge/version-3.0.0-6366F1?style=flat-square)
[![Download Latest Release](https://img.shields.io/badge/Download-Latest%20Release-10B981?style=flat-square)](https://github.com/showmodl/slate-releases/releases/latest)

<img src="docs/screenshots/hero-workspace.png" alt="Slate workspace preview" width="100%" />

## Highlights in v3.0.0

- **Command Center (`Alt + Space`)** — MRU live window switcher (jump between open windows instantly), `Shift + Enter` side-by-side 50/50 split, undoable **Focus Sweep** (minimizes unrelated background apps using `SW_MINIMIZE` only), draggable palette with saved position, clipboard history, local file search, calculator/converter, snippets, and QR bridge.
- **Pocket Window (`Alt + Q`)** — pin any window (messenger, terminal, docs) to a smart single-key toggle. Minimizes only when that window truly has focus; otherwise brings it forward while remembering your previous app.
- **1-Click Space Scenes** — capture a window layout per space and restore it with **Focus on Scene**: arranges target windows, sweeps unrelated apps (including maximized Electron windows), hides `main`, and sets clean Z-order and keyboard focus.
- **Quick Tool Modals (`0 MB` when closed)** — launch **Drop Studio**, **Image Converter**, and **PDF Tools** on demand as lazy modals from `Alt + Space` or the top bar, with automatic resource cleanup on close.
- **Dynamic Island (`Alt + M`)** — compact floating capsule for media playback, per-app volume mixer, Windows notifications with batch skip and auto-dismiss on chat focus, global mic mute, and Keep Awake.
- **0% Idle CPU & Deep Sleep** — event-driven `SetWinEventHook` window tracking, native WebView2 power saving when tucked into the tray, and lightweight Rust background alarms for Pomodoro, deadlines, and habits.

## Surface Engine — 4 Visual Shells

Switch the entire look of Slate globally or per space:

- **Slate Noir** — deep obsidian dark surface with subtle crisp borders.
- **Material You** — soft rounded tonal cards with adaptive accent tints.
- **Native Fluent** — Windows 11 glass aesthetics designed to blend with the OS.
- **Soft Paper** — calm warm-parchment palette across the workspace, Dynamic Island, and toasts.

<img src="docs/screenshots/shells-grid.png" alt="Slate Surface Engine showing 4 visual shells" width="100%" />

## Modular Spaces & Utilities

The widget drawer uses a streamlined two-tier catalog:

- **Core widgets** — Notepad, Shelf (drag-and-drop stash), Apps Launcher (per-space Start Menu shortcuts), Checklist, Pomodoro, and Web Block (multi-tab embedded sites with Local/Cloud AI side panel).
- **Planning & tools (collapsed by default)** — Habit Tracker, Weekly Schedule, Deadlines, Link Library, Today Hub, Drop Studio (local Wi-Fi QR transfer), Image Converter, PDF Tools, and PC Monitor.
- **Games Library** — unified Steam, Epic Games, and local folder scanner with automatic vertical cover matching.
- **Screen Tools** — Screen OCR, Screen Pin, Color Picker, and Pixel Ruler.

<img src="docs/screenshots/tools-showcase.png" alt="Slate Command Palette, OCR, and local media tools" width="100%" />
<img src="docs/screenshots/island-drop.png" alt="Slate Dynamic Island and Drop Studio QR transfer" width="100%" />

## Local-First & Zero-Server Sync

- **Atomic file storage** — all module data lives in a crash-safe, atomically written `slate-data.json`.
- **7-day auto-backups** — daily snapshots with 1-click restore in Settings.
- **Sync via any folder** — point Slate at OneDrive, Google Drive, or Syncthing with no accounts, no cloud relay, and no telemetry.
- **Built-in Diagnostics** — inspect WebView2 version, startup time, RAM breakdown, storage size, and global hotkey status directly in Settings.

## Default Global Shortcuts

All global shortcuts can be rebound or disabled in **Settings**:

| Shortcut | Action |
| --- | --- |
| `Ctrl + Alt + S` | Show / hide Slate |
| `Alt + Space` | Open Command Center (live windows, actions, files) |
| `Alt + V` | Open Clipboard History |
| `Alt + Q` | Toggle Pocket Window |
| `Alt + M` | Toggle Dynamic Island |
| `Alt + Shift + M` | Toggle global microphone mute |
| `Alt + Shift + A` | Toggle AI side panel |
| `Alt + Shift + T` | Screen OCR text capture |
| `Alt + Shift + P` | Pin screen region |
| `Alt + Shift + C` | Color Picker & Pixel Ruler |

## Tech Stack & Build from Source

Built with **Tauri v2**, **Rust 2024**, **Vanilla HTML/CSS/ES Modules** (no bundler), and **Microsoft Edge WebView2**.

```powershell
# Install Tauri CLI dependencies
npm install

# Run in development mode
npm run tauri dev

# Build release installer, portable .zip, latest.json & SHA256SUMS.txt
powershell -ExecutionPolicy Bypass -File scripts/build-release.ps1

# Run Rust unit tests
cd src-tauri
cargo test --lib
```

## Download

Get the latest Windows installer or portable archive from the [Slate Releases page](https://github.com/showmodl/slate-releases/releases/latest).
