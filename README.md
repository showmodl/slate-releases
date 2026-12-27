# Slate

Modular local-first workspace and desktop utility suite for Windows 11.

![Windows 11](https://img.shields.io/badge/Windows-11-0078D4?style=flat-square)
![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?style=flat-square)
![Rust 2024](https://img.shields.io/badge/Rust-2024-DEA584?style=flat-square)
![Version](https://img.shields.io/badge/version-2.4.0-6366F1?style=flat-square)
[![Download Latest Release](https://img.shields.io/badge/Download-Latest%20Release-10B981?style=flat-square)](https://github.com/showmodl/slate-releases/releases/latest)

<img src="docs/screenshots/hero-workspace.png" alt="Slate modular workspace preview" width="100%" />

## Surface Engine — 4 Visual Shells

Switch the entire look of Slate globally or assign a different shell to each space:

- **Slate Noir** — deep obsidian dark surface with crisp subtle borders.
- **Material You** — soft rounded tonal cards with adaptive accent tints.
- **Native Fluent** — Windows 11 glass aesthetics designed to blend with the OS.
- **Soft Paper** — calm warm-parchment palette across the workspace, Dynamic Island, and toasts.

<img src="docs/screenshots/shells-grid.png" alt="Slate Surface Engine showing 4 visual shells" width="100%" />

## Modular Workspace & Today Hub

Arrange only the windows you need across separate spaces and toggle unused modules in **Settings → Modules & Windows**:

- **Today** — unified daily summary pulling active/upcoming schedule slots, today's habits, approaching deadlines, and active checklist tasks into one window with 1-click toggles and live sync.
- **Weekly Schedule** — time-blocked week and day views with live event highlighting, multi-day entries, and day copying.
- **Habit Tracker** — counters, flexible `N×/week` goals, 12-week heatmap, day freezes, reminders in Dynamic Island, and quit anti-habits.
- **Deadlines** — countdown tracking with Dynamic Island alerts.
- **Checklist** — fast tasks with a slide-out rich notes drawer.
- **Notepad** — local rich-text editor with embedded media stored safely on disk.
- **Web Block** — embedded web panels and quick web clips inside your workspace.
- **Shelf** — drag-and-drop stash for files, folders, and links.
- **Link Library** — offline bookmark manager with instant search, custom collections, pinned favorites, and 1-click URL copy.
- **Pomodoro** — focus/break timer with Dynamic Island completion notifications.
- **PC Monitor** — lightweight system metrics widget.

## System Utilities & Local Tools

- **Dynamic / Static Island** — compact floating pill for media controls, Windows notification toasts, Keep Awake toggle, and global mic mute indicator.
- **Command Palette (`Alt + Space`)** — launcher for actions, routines, window layouts, clipboard history (text & screenshots with auto-paste), local file search with native drag-and-drop, calculator/converter/snippets, and QR bridge.
- **Drop Studio** — local Wi-Fi file and text transfers between PC and phone via QR code (no cloud relay).
- **Image Converter** — quick local conversions between `WEBP`, `JPG`, and `PNG`.
- **PDF Tools** — offline PDF utilities inside the workspace.
- **Screen Pin** — pin any screen region on top of other windows.
- **Screen OCR** — capture text from anywhere on screen with quick actions (copy, Notepad, AI panel).
- **Color Picker & Pixel Ruler** — instant screen color sampling and pixel measurement overlay.

<img src="docs/screenshots/tools-showcase.png" alt="Slate Command Palette, OCR, and local media tools" width="100%" />
<img src="docs/screenshots/island-drop.png" alt="Slate Dynamic Island and Drop Studio QR transfer" width="100%" />

## Local-First & Zero-Server Sync

- **Atomic file storage** — v2.4 moves module data out of WebView2 cache into a crash-safe, atomically written `slate-data.json`.
- **7-day auto-backups** — automatic daily snapshots with 1-click restore from Settings.
- **Sync via any folder** — point Slate at a OneDrive, Google Drive, or Syncthing folder to sync across PCs with no Slate servers, no accounts, and no telemetry.
- **Built-in Diagnostics** — inspect WebView2 version, startup time, storage size, and global hotkey statuses, or copy a clean diagnostic report from Settings.

## Default Global Shortcuts

All global shortcuts can be rebound or disabled in **Settings**:

| Shortcut | Action |
| --- | --- |
| `Ctrl + Alt + S` | Show / hide Slate |
| `Alt + Space` | Open Command Palette (actions, clipboard history, files) |
| `Alt + M` | Toggle Dynamic Island |
| `Alt + G` | Toggle global microphone mute |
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

# Build production installer
npm run tauri build

# Run Rust unit tests
cd src-tauri
cargo test --lib
```

## Download

Get the latest Windows installer from the [Slate Releases page](https://github.com/showmodl/slate-releases/releases/latest).
