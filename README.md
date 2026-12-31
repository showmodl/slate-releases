<div align="center">
  <img src="assets/app-icon.png" width="76" height="76" alt="Slate icon" />
  <h1>Slate</h1>
  <p><strong>Fast command center and modular workspace hub for Windows 11 — without replacing your taskbar.</strong></p>

  <p>
    <img src="https://img.shields.io/badge/Windows%2011-x64-1E293B?style=flat-square&labelColor=0D0F14" alt="Windows 11 x64" />
    <img src="https://img.shields.io/badge/Tauri-v2-24C8DB?style=flat-square&logo=tauri&logoColor=white&labelColor=0D0F14" alt="Tauri v2" />
    <img src="https://img.shields.io/badge/Rust-2024-DEA584?style=flat-square&logo=rust&logoColor=white&labelColor=0D0F14" alt="Rust 2024" />
    <img src="https://img.shields.io/badge/Version-3.0.0-6366F1?style=flat-square&labelColor=0D0F14" alt="Version 3.0.0" />
    <img src="https://img.shields.io/badge/Idle%20CPU-0%25-10B981?style=flat-square&labelColor=0D0F14" alt="0% Idle CPU" />
    <img src="https://img.shields.io/badge/Local--First-Zero%20Cloud-8B5CF6?style=flat-square&labelColor=0D0F14" alt="Local-First" />
  </p>

  <p>
    <a href="https://github.com/showmodl/slate-releases/releases/latest"><strong>Download Latest (.exe / .zip)</strong></a>
    &nbsp;&middot;&nbsp;
    <a href="#inside-slate">Screenshots</a>
    &nbsp;&middot;&nbsp;
    <a href="#core-capabilities">Features</a>
    &nbsp;&middot;&nbsp;
    <a href="#keyboard-shortcuts">Shortcuts</a>
    &nbsp;&middot;&nbsp;
    <a href="https://github.com/showmodl/slate-releases/releases">All Releases</a>
    &nbsp;&middot;&nbsp;
    <a href="https://github.com/showmodl/slate-releases/issues">Report a Bug</a>
  </p>
</div>

<p align="center">
  <img src="assets/hero-banner.png" alt="Slate — Command Center & Modular Hub for Windows 11" width="100%" />
</p>

---

## Inside Slate

<p align="center">
  <img src="screenshots/hero.jpeg" alt="Slate Modular Workspace" width="100%" /><br />
  <sub><strong>Modular Spaces</strong> — floating tools, top static media bar, custom wallpapers, and bottom space dock</sub>
</p>

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="screenshots/pallet.png" alt="Slate Command Center" width="100%" /><br />
      <sub><strong>Command Center (<kbd>Alt</kbd> + <kbd>Space</kbd>)</strong> — live windows, snap layouts, files, snippets &amp; commands</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="screenshots/island.png" alt="Slate Dynamic Island" width="100%" /><br />
      <sub><strong>Dynamic Island (<kbd>Alt</kbd> + <kbd>M</kbd>)</strong> — floating media bar, per-app mixer &amp; notifications</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="screenshots/hero2.png" alt="Slate Widget Drawer" width="100%" /><br />
      <sub><strong>Modular Widget Drawer</strong> — enable only the modules you need per space</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="screenshots/settings.png" alt="Slate Settings" width="100%" /><br />
      <sub><strong>Searchable Settings</strong> — instant search across modules, hotkeys, sounds &amp; local sync</sub>
    </td>
  </tr>
</table>

---

## Why Slate?

Most desktop hubs either replace your Windows shell (breaking taskbar muscle memory) or ship as heavy Electron apps idling at hundreds of megabytes of RAM. **Slate** takes a cleaner approach:

- **Works with Windows 11, never against it** — keeps your native taskbar intact while solving `Alt + Tab` chaos with instant MRU window switching, 1-click split tiling, a focus-aware Pocket Window, and per-space Window Scenes.
- **0% Idle CPU & WebView2 Deep Sleep** — event-driven Win32 window tracking (`SetWinEventHook` with zero polling loops), automatic tray sleep, and lightweight Rust background alarms.
- **0 MB on-demand utilities** — heavy single-use tools (**Drop Studio**, **Image Converter**, **PDF Tools**) load lazily as modals and release memory completely when closed.
- **100% Local-First** — crash-safe atomic `slate-data.json`, 7-day rolling auto-backups, and folder sync via OneDrive, Google Drive, or Syncthing. Zero accounts, zero subscriptions, zero telemetry.

---

## Core Capabilities

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Command Center (<kbd>Alt</kbd> + <kbd>Space</kbd>)</h3>
      <p>
        Instant MRU live window switcher with <strong>All / Windows / Commands</strong> filters and visual snap controls
        on every window row: <strong>Left 50%</strong> (<kbd>Alt</kbd> + <kbd>&larr;</kbd>),
        <strong>Right 50%</strong> (<kbd>Alt</kbd> + <kbd>&rarr;</kbd>),
        <strong>50/50 Pair</strong> (<kbd>Shift</kbd> + <kbd>Enter</kbd>), and
        <strong>Maximize</strong> (<kbd>Alt</kbd> + <kbd>&uarr;</kbd>).
        Draggable window with saved position, all-drives file search with native drag-out, calculator, snippets, and QR bridge.
      </p>
    </td>
    <td width="50%" valign="top">
      <h3>Space Scenes &amp; Pocket Window</h3>
      <p>
        <strong>Unified Scene button</strong> in the top bar captures open windows and autorun apps/URLs for each space,
        restoring your exact layout in one click with clean Z-order and keyboard focus.<br /><br />
        <strong>Pocket Window (<kbd>Alt</kbd> + <kbd>Q</kbd>)</strong> binds any app (chat, terminal, docs) to a focus-aware toggle
        that lifts or minimizes cleanly while remembering your previous window.
      </p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Dynamic Island (<kbd>Alt</kbd> + <kbd>M</kbd>)</h3>
      <p>
        Compact floating capsule over any window or fullscreen game: live media controls, per-app Windows volume mixer,
        audio output switcher, Windows notifications with batch skip and auto-dismiss on chat focus,
        global microphone mute (<kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>M</kbd>), custom sounds, and Keep Awake timer.
      </p>
    </td>
    <td width="50%" valign="top">
      <h3>Quick Tool Modals &amp; Clipboard (<kbd>Alt</kbd> + <kbd>V</kbd>)</h3>
      <p>
        Launch <strong>Drop Studio</strong> (LAN Wi-Fi QR file &amp; text transfer), <strong>Image Converter</strong>
        (batch WebP/AVIF/PNG/JPG/ICO/SVG, resize, EXIF strip, clipboard paste), and <strong>PDF Tools</strong>
        (merge, split, extract) on demand from the top bar or Command Center.<br /><br />
        Dedicated <strong>Clipboard History (<kbd>Alt</kbd> + <kbd>V</kbd>)</strong> with auto-paste, pinning, image previews, OCR, and QR export.
      </p>
    </td>
  </tr>
</table>

---

## Surface Engine — 4 Visual Shells

Switch the entire look and feel globally or **per space** — synchronized across the main canvas, Command Center, and Dynamic Island:

| Shell | Aesthetic | Best For |
| :--- | :--- | :--- |
| **Slate Noir** | Deep OLED obsidian surfaces with crisp hairline borders | Low-glare focus, OLED screens, dark setups |
| **Material You** | Soft rounded tonal cards with adaptive wallpaper-derived accent palette | Expressive color-matched workspaces |
| **Native Fluent** | Windows 11 Mica/Acrylic glass aesthetics designed to blend with the OS | Native Windows 11 look &amp; feel |
| **Soft Paper** | Calm warm-parchment daylight theme across UI, Island, and modals | Bright rooms &amp; comfortable daytime reading |

---

## Spaces & Built-in Modules

Create unlimited spaces in the bottom dock (drag to reorder, <kbd>Ctrl</kbd> + <kbd>1..9</kbd> to switch, per-space wallpapers and scenes):

<details open>
  <summary><strong>Core Canvas Widgets</strong> (6 everyday modules)</summary>
  <ul>
    <li><strong>Notepad</strong> — multi-tab rich/Markdown notes with search, checklists, and always-on-top pinned sticky windows.</li>
    <li><strong>Shelf</strong> — drag-and-drop stash for files, folders, and quick links across spaces.</li>
    <li><strong>Apps Launcher</strong> — per-space Start Menu &amp; custom program shortcuts.</li>
    <li><strong>Checklist</strong> — fast daily task lists with instant progress tracking.</li>
    <li><strong>Pomodoro</strong> — focus timer with Rust-backed background alarms and Dynamic Island finish notifications.</li>
    <li><strong>Web Block &amp; AI Side Panel</strong> — multi-tab embedded sites with zoom/auto-refresh plus slide-out Cloud &amp; Local LM Studio AI drawer (<kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>A</kbd>).</li>
  </ul>
</details>

<details>
  <summary><strong>Planning, Games &amp; Screen Utilities</strong></summary>
  <ul>
    <li><strong>Planning suite</strong> — Today Hub, Weekly Schedule, Habit Tracker (streaks, heatmaps, freeze days, reminders), Deadlines, Link Library, and PC Resource Monitor.</li>
    <li><strong>Games Library</strong> — unified Steam, Epic Games Launcher (v1 &amp; v2), and custom local-folder scanner with automatic vertical cover matching.</li>
    <li><strong>Screen Tools</strong> — offline Windows Screen OCR (<kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>T</kbd>), floating Screen Pin snapshots (<kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>P</kbd>), and Color Picker + Pixel Ruler (<kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>C</kbd>).</li>
    <li><strong>PC Power Timer</strong> — scheduled shutdown, restart, or sleep with snooze/cancel directly from Dynamic Island.</li>
  </ul>
</details>

---

## Keyboard Shortcuts

All shortcuts can be customized or disabled in **Settings &rarr; Hotkeys**:

| Shortcut | Action |
| :--- | :--- |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>S</kbd> | Show / hide Slate |
| <kbd>Alt</kbd> + <kbd>Space</kbd> | Open Command Center (live windows, snap layouts, files, commands) |
| <kbd>Alt</kbd> + <kbd>V</kbd> | Open Clipboard History directly |
| <kbd>Alt</kbd> + <kbd>Q</kbd> | Toggle Pocket Window |
| <kbd>Alt</kbd> + <kbd>M</kbd> | Toggle Dynamic Island |
| <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>M</kbd> | Toggle global microphone mute |
| <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>A</kbd> | Toggle AI side panel |
| <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>T</kbd> | Screen OCR text capture |
| <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>P</kbd> | Pin screen region |
| <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>C</kbd> | Color Picker &amp; Pixel Ruler |

---

## Download & Installation

1. Download the **Installer** (`.exe` / `.msi`) or **Portable Archive** (`.zip`) from the **[Latest Release](https://github.com/showmodl/slate-releases/releases/latest)**.
2. Run the installer *(for unsigned indie releases, Windows SmartScreen may appear on first launch — click **More info &rarr; Run anyway**)*.
3. Future updates are delivered automatically via Slate's built-in updater, and every release includes `SHA256SUMS.txt` for checksum verification.

**Requirements:** Windows 11 (x64) &middot; Built with **Tauri v2 + Rust 2024** &middot; **English, Українська, Русский**

---

<div align="center">
  <sub>Built by <a href="https://github.com/showmodl">showmodl</a> &middot; <a href="https://github.com/showmodl/slate-releases/releases/latest">Download Slate</a> &middot; <a href="https://github.com/showmodl/slate-releases/issues">Report a Bug</a></sub>
</div>
