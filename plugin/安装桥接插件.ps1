# Install the ticker bridge plugin into the DSH desktop profile.
# Safe + reversible: backs up package.json, copies the package, adds one dependency.
# Run:  powershell -ExecutionPolicy Bypass -File 安装桥接插件.ps1
$ErrorActionPreference = 'Stop'

$src     = Join-Path $PSScriptRoot 'dsh-ticker-bridge'
$profile = Join-Path $env:USERPROFILE '.dsh\profiles\desktop'
$pkgJson = Join-Path $profile 'package.json'
$dest    = Join-Path $profile 'node_modules\dsh-ticker-bridge'
$backup  = Join-Path $profile ('package.json.bak-ticker-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))

if (-not (Test-Path $src)) { throw "source missing: $src" }
if (-not (Test-Path $pkgJson)) { throw "profile manifest missing: $pkgJson" }

Copy-Item $pkgJson $backup -Force
Write-Host "backup -> $backup"

if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item (Join-Path $src '*') $dest -Recurse -Force
Write-Host "copied -> $dest"

$json = Get-Content $pkgJson -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $json.dependencies) {
  $json | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{})
}
$json.dependencies | Add-Member -NotePropertyName 'dsh-ticker-bridge' -NotePropertyValue '0.3.0' -Force

# IMPORTANT: DSH only mounts packages listed in dsh.profile.bundles.
# Without this the plugin sits in node_modules and is never loaded.
$bundles = @($json.dsh.profile.bundles)
if ($bundles -notcontains 'dsh-ticker-bridge') {
  $json.dsh.profile.bundles = @($bundles + 'dsh-ticker-bridge')
}

$out = $json | ConvertTo-Json -Depth 12
[System.IO.File]::WriteAllText($pkgJson, $out, (New-Object System.Text.UTF8Encoding($false)))
Write-Host 'dependency registered: dsh-ticker-bridge@0.3.0 (and added to dsh.profile.bundles)'
Write-Host ''
Write-Host 'NEXT: restart DeepSeek Harness. Rollback = 卸载桥接插件.ps1 or restore the backup file above.'
