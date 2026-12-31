# Slate v3.0.0 — Command Center, Window Control & Zero-Bloat Polish

**Slate v3.0.0** evolves Slate into a fast command center and modular workspace hub for Windows 11 — solving `Alt + Tab` window clutter without replacing the native taskbar, while keeping `0%` idle CPU in the tray.

---

## What's New in v3.0.0

### Command Center (`Alt + Space`) & Clipboard (`Alt + V`)
- **MRU Live Window Switcher** — jump between open Windows apps instantly, filter with **All / Windows / Commands** scope tabs, and snap any window right from its row: **Left 50%** (`Alt + ←`), **Right 50%** (`Alt + →`), **50/50 Pair** (`Shift + Enter`), or **Maximize** (`Alt + ↑`).
- **Dedicated Clipboard Shortcut (`Alt + V`)** — opens Clipboard History directly without colliding with Command Center.
- **Draggable Panel** — drag the quick panel anywhere on screen; its position is remembered and clamped cleanly across multi-monitor setups.

### Pocket Window (`Alt + Q`) & 1-Click Space Scenes
- **Pocket Window (`Alt + Q`)** — pin any messenger, terminal, or reference window to a smart single-key toggle that lifts or minimizes cleanly while preserving your previous focus.
- **Unified Topbar Scene Button** — combines saved window layouts and per-space autorun apps/URLs into a single topbar control (`+ Scene` / `▶ Scene · N`) with clean Z-order restoration and focus handoff.

### Quick Tool Modals (`0 MB` when closed) & Airy Starter Preset
- **Lazy Tool Modals** — **Drop Studio**, **Image Converter**, and **PDF Tools** open on demand from `Alt + Space` or the top bar and unload completely when closed.
- **Two-Tier Widget Drawer** — 6 core everyday widgets up front; planning & system modules tucked into a collapsible secondary section.
- **Fresh Starter Preset** — new installations start with a clean, breathable workspace (`Work`, `Study`, `Games`).

### Visual Polish, Animations & Onboarding
- **Smooth Choreography** — refined enter/exit animations for Dynamic Island, Command Center, modals, and two-phase audio-source drop expansion in the static top bar.
- **Soft Paper High-Contrast Audit** — crisp dark ink, monochrome SVG audio controls across all 4 Surface Engine shells, and adaptive Material You modal controls.
- **5-Step Interactive Guide** — live spotlight walkthrough covering Spaces, Widgets & Tools, Scenes & Windows, Dynamic Island, and live Surface Shell preview.

---

## Downloads

| File | Description |
| :--- | :--- |
| `slate_3.0.0_x64-setup.exe` | Standard Windows 11 NSIS installer (recommended, supports auto-updates) |
| `slate_3.0.0_x64_en-US.msi` | Windows MSI installer package |
| `slate_3.0.0_x64_portable.zip` | Portable build — extract and run `slate.exe` with no installation |
| `SHA256SUMS.txt` | SHA-256 checksums for all release artifacts |

### Verify Download Integrity (PowerShell)

```powershell
Get-FileHash .\slate_3.0.0_x64-setup.exe -Algorithm SHA256
```

Compare the output against `SHA256SUMS.txt`.

---

## Upgrading from v2.x

- Existing workspaces, notes, habits, schedules, hotkeys, and custom wallpapers are preserved automatically (`slate-data.json` + `settings.json`).
- A daily backup snapshot is kept automatically in **Settings → Storage & Backups** (7-day rolling retention).
- **Requirements:** Windows 11 (x64) with Microsoft Edge WebView2 Runtime.
