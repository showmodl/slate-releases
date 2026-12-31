param(
    [string]$Notes = "Slate Release",
    [string]$KeyPath = "$HOME\.tauri\slate.key",
    [string]$KeyPassword = "",
    [string]$Repo = "showmodl/slate-releases",
    [switch]$SkipBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Get-FileSha256Upper {
    param([string]$FilePath)
    return (Get-FileHash -Algorithm SHA256 -Path $FilePath).Hash.ToUpperInvariant()
}

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ConfPath = Join-Path $ProjectRoot "src-tauri\tauri.conf.json"
if (-not (Test-Path $ConfPath)) {
    throw "Config file not found: $ConfPath"
}

$Conf = Get-Content -Path $ConfPath -Raw -Encoding UTF8 | ConvertFrom-Json
$Version = [string]$Conf.version
if ([string]::IsNullOrWhiteSpace($Version)) {
    throw "Missing version field in tauri.conf.json"
}

if ([string]::IsNullOrWhiteSpace($env:TAURI_SIGNING_PRIVATE_KEY)) {
    if (Test-Path $KeyPath) {
        $env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content -Path $KeyPath -Raw -Encoding UTF8).Trim()
        Write-Host "Loaded signing key from $KeyPath" -ForegroundColor Cyan
    } else {
        Write-Host "Error: TAURI_SIGNING_PRIVATE_KEY is not set." -ForegroundColor Red
        Write-Host "Generate a key: npx tauri signer generate -w `"$KeyPath`"" -ForegroundColor Yellow
        Write-Host "Or pass -KeyPath <path_to_key>." -ForegroundColor Yellow
        exit 1
    }
}

if ($PSBoundParameters.ContainsKey("KeyPassword")) {
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = $KeyPassword
} elseif ($null -eq $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""
}

if (-not $SkipBuild) {
    Write-Host "Building Slate v$Version release (NSIS/MSI + portable + signature)..." -ForegroundColor Cyan
    Push-Location $ProjectRoot
    try {
        npm run tauri build
        if ($LASTEXITCODE -ne 0) {
            throw "Build failed with exit code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

$NsisDir = Join-Path $ProjectRoot "src-tauri\target\release\bundle\nsis"
if (-not (Test-Path $NsisDir)) {
    throw "NSIS bundle directory not found: $NsisDir"
}

$AllInstallers = @(Get-ChildItem -Path $NsisDir -Filter "*-setup.exe" | Sort-Object LastWriteTime -Descending)
if ($AllInstallers.Count -eq 0) {
    throw "No *-setup.exe installer found in $NsisDir"
}

$Installer = $AllInstallers | Where-Object { $_.Name -like "*$Version*" } | Select-Object -First 1
if (-not $Installer) {
    $Installer = $AllInstallers[0]
}

$SigFile = "$($Installer.FullName).sig"
if (-not (Test-Path $SigFile)) {
    throw "Signature file not found: $SigFile. Check createUpdaterArtifacts and TAURI_SIGNING_PRIVATE_KEY."
}

$ReleaseOut = Join-Path $ProjectRoot "release-out"
if (-not (Test-Path $ReleaseOut)) {
    New-Item -ItemType Directory -Path $ReleaseOut | Out-Null
}

$SafeExeName = $Installer.Name -replace "\s+", "_"
$SafeSigName = "$SafeExeName.sig"

$DestExe = Join-Path $ReleaseOut $SafeExeName
$DestSig = Join-Path $ReleaseOut $SafeSigName
Copy-Item -Path $Installer.FullName -Destination $DestExe -Force
Copy-Item -Path $SigFile -Destination $DestSig -Force

$ChecksumEntries = New-Object System.Collections.Generic.List[string]
$ExeHash = Get-FileSha256Upper -FilePath $DestExe
$ChecksumEntries.Add("$ExeHash  $SafeExeName")

# Copy MSI installer if built alongside NSIS.
$MsiDir = Join-Path $ProjectRoot "src-tauri\target\release\bundle\msi"
$DestMsi = $null
if (Test-Path $MsiDir) {
    $AllMsis = @(Get-ChildItem -Path $MsiDir -Filter "*.msi" | Sort-Object LastWriteTime -Descending)
    $Msi = $AllMsis | Where-Object { $_.Name -like "*$Version*" } | Select-Object -First 1
    if (-not $Msi -and $AllMsis.Count -gt 0) {
        $Msi = $AllMsis[0]
    }
    if ($Msi) {
        $SafeMsiName = $Msi.Name -replace "\s+", "_"
        $DestMsi = Join-Path $ReleaseOut $SafeMsiName
        Copy-Item -Path $Msi.FullName -Destination $DestMsi -Force
        $MsiHash = Get-FileSha256Upper -FilePath $DestMsi
        $ChecksumEntries.Add("$MsiHash  $SafeMsiName")
    }
}

# Build portable .zip from release binary + sidecar DLLs (if present).
$ReleaseBinDir = Join-Path $ProjectRoot "src-tauri\target\release"
$MainExe = Join-Path $ReleaseBinDir "slate.exe"
$PortableZipName = "slate_${Version}_x64_portable.zip"
$DestPortableZip = Join-Path $ReleaseOut $PortableZipName

if (Test-Path $MainExe) {
    $StagingDir = Join-Path $ReleaseOut "_portable_staging"
    if (Test-Path $StagingDir) {
        Remove-Item -Path $StagingDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $StagingDir | Out-Null
    try {
        Copy-Item -Path $MainExe -Destination (Join-Path $StagingDir "slate.exe") -Force
        Get-ChildItem -Path $ReleaseBinDir -Filter "*.dll" -File | ForEach-Object {
            Copy-Item -Path $_.FullName -Destination (Join-Path $StagingDir $_.Name) -Force
        }
        $ReadmePath = Join-Path $ProjectRoot "README.md"
        if (Test-Path $ReadmePath) {
            Copy-Item -Path $ReadmePath -Destination (Join-Path $StagingDir "README.md") -Force
        }
        if (Test-Path $DestPortableZip) {
            Remove-Item -Path $DestPortableZip -Force
        }
        Compress-Archive -Path (Join-Path $StagingDir "*") -DestinationPath $DestPortableZip -CompressionLevel Optimal -Force
    } finally {
        if (Test-Path $StagingDir) {
            Remove-Item -Path $StagingDir -Recurse -Force
        }
    }
    $PortableHash = Get-FileSha256Upper -FilePath $DestPortableZip
    $ChecksumEntries.Add("$PortableHash  $PortableZipName")
} else {
    Write-Warning "Portable binary not found at $MainExe; skipping $PortableZipName."
}

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$ChecksumsPath = Join-Path $ReleaseOut "SHA256SUMS.txt"
[System.IO.File]::WriteAllText($ChecksumsPath, ($ChecksumEntries -join "`n") + "`n", $Utf8NoBom)

$Signature = (Get-Content -Path $SigFile -Raw -Encoding UTF8).Trim()
$PubDate = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ")
$DownloadUrl = "https://github.com/$Repo/releases/download/v$Version/$SafeExeName"

$ManifestObj = [ordered]@{
    version   = $Version
    notes     = $Notes
    pub_date  = $PubDate
    platforms = [ordered]@{
        "windows-x86_64" = [ordered]@{
            signature = $Signature
            url       = $DownloadUrl
        }
    }
}

$LatestJson = $ManifestObj | ConvertTo-Json -Depth 5
$LatestPath = Join-Path $ReleaseOut "latest.json"
[System.IO.File]::WriteAllText($LatestPath, $LatestJson + "`n", $Utf8NoBom)

Write-Host ""
Write-Host "Slate v$Version release artifacts ready in: $ReleaseOut" -ForegroundColor Green
Write-Host "Files to upload to GitHub Release (tag v$Version):" -ForegroundColor Cyan
Write-Host "  - $SafeExeName"
Write-Host "  - $SafeSigName"
if ($DestMsi) {
    Write-Host "  - $(Split-Path -Leaf $DestMsi)"
}
if (Test-Path $DestPortableZip) {
    Write-Host "  - $PortableZipName"
}
Write-Host "  - latest.json"
Write-Host "  - SHA256SUMS.txt"
Write-Host ""
Write-Host "SHA256 checksums:" -ForegroundColor Cyan
foreach ($Line in $ChecksumEntries) {
    Write-Host "  $Line"
}
Write-Host ""
Write-Host "Release page: https://github.com/$Repo/releases/new?tag=v$Version" -ForegroundColor Yellow
