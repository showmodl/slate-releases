param(
    [string]$Notes = "Обновление Slate",
    [string]$KeyPath = "$HOME\.tauri\slate.key",
    [string]$KeyPassword = "",
    [string]$Repo = "showmodl/slate-releases",
    [switch]$SkipBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ConfPath = Join-Path $ProjectRoot "src-tauri\tauri.conf.json"
if (-not (Test-Path $ConfPath)) {
    throw "Не найден файл конфигурации: $ConfPath"
}

$Conf = Get-Content -Path $ConfPath -Raw -Encoding UTF8 | ConvertFrom-Json
$Version = [string]$Conf.version
if ([string]::IsNullOrWhiteSpace($Version)) {
    throw "В tauri.conf.json не указано поле version"
}

if ([string]::IsNullOrWhiteSpace($env:TAURI_SIGNING_PRIVATE_KEY)) {
    if (Test-Path $KeyPath) {
        $env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content -Path $KeyPath -Raw -Encoding UTF8).Trim()
        Write-Host "Ключ подписи загружен из $KeyPath" -ForegroundColor Cyan
    } else {
        Write-Host "Ошибка: не задан приватный ключ подписи Tauri." -ForegroundColor Red
        Write-Host "Создайте ключ: npx tauri signer generate -w `"$KeyPath`"" -ForegroundColor Yellow
        Write-Host "Или передайте путь через -KeyPath <путь_к_ключу>." -ForegroundColor Yellow
        exit 1
    }
}

if ($PSBoundParameters.ContainsKey("KeyPassword")) {
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = $KeyPassword
} elseif ($null -eq $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""
}

if (-not $SkipBuild) {
    Write-Host "Сборка релиза Slate v$Version (NSIS + подпись)..." -ForegroundColor Cyan
    Push-Location $ProjectRoot
    try {
        npm run tauri build
        if ($LASTEXITCODE -ne 0) {
            throw "Сборка завершилась с кодом $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

$NsisDir = Join-Path $ProjectRoot "src-tauri\target\release\bundle\nsis"
if (-not (Test-Path $NsisDir)) {
    throw "Папка NSIS-сборки не найдена: $NsisDir"
}

$AllInstallers = @(Get-ChildItem -Path $NsisDir -Filter "*-setup.exe" | Sort-Object LastWriteTime -Descending)
if ($AllInstallers.Count -eq 0) {
    throw "Не найден установщик *-setup.exe в $NsisDir"
}

$Installer = $AllInstallers | Where-Object { $_.Name -like "*$Version*" } | Select-Object -First 1
if (-not $Installer) {
    $Installer = $AllInstallers[0]
}

$SigFile = "$($Installer.FullName).sig"
if (-not (Test-Path $SigFile)) {
    throw "Не найден файл подписи $SigFile. Проверьте createUpdaterArtifacts и TAURI_SIGNING_PRIVATE_KEY."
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
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($LatestPath, $LatestJson + "`n", $Utf8NoBom)

Write-Host ""
Write-Host "Релиз Slate v$Version готов в папке: $ReleaseOut" -ForegroundColor Green
Write-Host "Файлы для загрузки на GitHub Release (тег v$Version):" -ForegroundColor Cyan
Write-Host "  1) $SafeExeName"
Write-Host "  2) $SafeSigName"
Write-Host "  3) latest.json"
Write-Host ""
Write-Host "Откройте: https://github.com/$Repo/releases/new?tag=v$Version" -ForegroundColor Yellow
