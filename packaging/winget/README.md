# Winget Manifest Template (`showmodl.Slate`)

1. Run `powershell -ExecutionPolicy Bypass -File scripts/build-release.ps1` to generate `release-out/slate_3.0.0_x64-setup.exe`, `slate_3.0.0_x64_portable.zip`, `latest.json`, and `SHA256SUMS.txt`.
2. Upload the generated artifacts to GitHub Release tag `v3.0.0` at `https://github.com/showmodl/slate-releases/releases/tag/v3.0.0`.
3. Copy the uppercase 64-char SHA-256 hash for `slate_3.0.0_x64-setup.exe` from `release-out/SHA256SUMS.txt` into `InstallerSha256` inside `showmodl.Slate.installer.yaml`.
4. Update `ReleaseDate` in `showmodl.Slate.installer.yaml` (`YYYY-MM-DD`) and `License` / `LicenseUrl` in `showmodl.Slate.locale.en-US.yaml` if you publish under an OSI license.
5. Validate locally before opening a PR to `microsoft/winget-pkgs`:
   ```powershell
   winget validate --manifest packaging\winget
   ```
