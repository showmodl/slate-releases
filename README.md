<div align="center">

# Slate

**Modular local-first desktop workspace and system utilities for Windows 11**

[![Latest Release](https://img.shields.io/github/v/release/showmodl/slate-releases?style=for-the-badge&color=6366f1&label=Release&cacheSeconds=3600)](https://github.com/showmodl/slate-releases/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/showmodl/slate-releases/total?style=for-the-badge&color=10b981&label=Downloads)](https://github.com/showmodl/slate-releases/releases)
[![Platform](https://img.shields.io/badge/Windows%2011-x64-0078D6?style=for-the-badge&logo=windows11&logoColor=white)](https://github.com/showmodl/slate-releases/releases/latest)
[![Stars](https://img.shields.io/github/stars/showmodl/slate-releases?style=for-the-badge&color=eab308&label=Stars&cacheSeconds=3600)](https://github.com/showmodl/slate-releases/stargazers)

<br />

**[Download Latest Installer (.exe)](https://github.com/showmodl/slate-releases/releases/latest)** · **[All Releases & Changelog](https://github.com/showmodl/slate-releases/releases)** · **[Report a Bug](https://github.com/showmodl/slate-releases/issues)**

</div>

---

<!-- СЮДА ВСТАВЬ ГЛАВНЫЙ СКРИНШОТ (просто перетащи PNG прямо в редактор GitHub — он сам сгенерирует ссылку) -->
<!-- ![Slate Workspace](docs/screenshots/hero-workspace.png) -->

## What is Slate?

**Slate** replaces a dozen scattered tray utilities and browser tabs with one fast, offline-first workspace built on **Tauri v2 + Rust**. No accounts, no subscriptions, no telemetry — your notes, habits, schedules, and files stay on your machine.

---

## Key Features

### 🎨 Surface Engine — 4 Visual Shells
Switch the entire look and feel globally or **per workspace**, with independent or global wallpapers:
- **Slate Noir** — deep low-glare graphite dark theme
- **Material You** — adaptive tonal surfaces generated from your accent color
- **Native Fluent** — crisp Windows 11 Mica/Acrylic aesthetic
- **Soft Paper** — calm warm parchment light theme

### ☀️ Modular Planning & Workspace
Enable only the windows you actually use under **Settings → Modules & Windows** (disabling a module hides it without deleting data):
- **Today Summary** — live daily hub pulling current schedule slots, habits, deadlines, and checklist tasks into one view with instant two-way sync
- **Weekly Schedule** — Today & Week views, live progress on the active slot, countdown to the next event, multi-day slot creation
- **Habit Tracker 2.0** — Yes/No habits, numeric target counters, Quit anti-habits, flexible weekly goals, day freeze, 12-week heatmap & archive
- **Web Panel Engine 2.0** — pin live sections of dynamic websites (tables, dashboards, outage schedules) with semantic step replay and non-destructive sector isolation
- **Notes, Deadlines, Checklist, Link Library, Shelf, Pomodoro & System Monitor**

### 🏝️ Dynamic Island & System Utilities
Always one shortcut away, even when the main canvas is minimized:
- **Dynamic / Static Island** — Keep Awake, quick mic mute, live timers, and customizable notification sounds (6 built-in Web Audio tones + custom `MP3/WAV/OGG/M4A` files per category)
- **Command Palette (`Alt + Space`)** — instant app launcher, clipboard history, and QR bridge
- **Drop Studio** — instant local Wi-Fi file & text sharing between PC and phone via QR code
- **Screen Tools** — **Screen Pin** (floating always-on-top screenshots), **Screen OCR** with quick actions, **Color Picker & Pixel Ruler**
- **Local Media Tools** — offline **Image Converter** and **PDF Tools** (merge, split, extract)

### 💾 Local-First Storage & Zero-Server Sync
- **Atomic JSON storage (`slate-data.json`)** — crash-safe writes instead of fragile browser cache
- **7-day rolling auto-backups** — automatic daily snapshots with one-click restore in Settings
- **Sync via any folder** — point Slate to your OneDrive, Google Drive, or Syncthing folder to sync across multiple PCs with zero accounts

---

## Default Global Shortcuts

All shortcuts can be customized or disabled under **Settings → Hotkeys** (with built-in conflict detection and instant settings search):

| Shortcut | Action |
| :--- | :--- |
| `Alt + Space` | Command Palette / Quick Capture |
| `Alt + M` | Toggle Dynamic Island |
| `Control + Alt + S` | Show / Hide Slate |
| `Alt + Shift + T` | Screen OCR |
| `Alt + Shift + P` | Screen Pin |
| `Alt + Shift + C` | Color Picker & Ruler |

---

## Installation

1. Download **`slate_x.x.x_x64-setup.exe`** from the **[Latest Release](https://github.com/showmodl/slate-releases/releases/latest)**.
2. Run the installer. *(Since Slate is an indie app without a paid EV code-signing certificate, Windows SmartScreen may show a warning on first launch — click **More info → Run anyway**.)*
3. Future updates are delivered automatically via the built-in signed updater.

---

## Tech Stack

- **Core:** Rust 2024 + Tauri v2 (WebView2)
- **Frontend:** Vanilla ES Modules (zero bundlers, lazy-loaded windows)
- **Languages:** English, Українська, Русский

<div align="center">
<sub>Built by <a href="https://github.com/showmodl">showmodl</a> · Made for Windows 11</sub>
</div>
