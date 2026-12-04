# Remove the ticker bridge plugin from the DSH desktop profile.
# Run:  powershell -ExecutionPolicy Bypass -File 卸载桥接插件.ps1
$ErrorActionPreference = 'Stop'

$profile = Join-Path $env:USERPROFILE '.dsh\profiles\desktop'
$pkgJson = Join-Path $profile 'package.json'
$dest    = Join-Path $profile 'node_modules\dsh-ticker-bridge'

if (Test-Path $dest) {
  Remove-Item $dest -Recurse -Force
  Write-Host "removed -> $dest"
}

if (Test-Path $pkgJson) {
  $backup = Join-Path $profile ('package.json.bak-ticker-undo-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
  Copy-Item $pkgJson $backup -Force
  $json = Get-Content $pkgJson -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($json.dependencies) {
    $json.dependencies.PSObject.Properties.Remove('dsh-ticker-bridge')
  }
  $out = $json | ConvertTo-Json -Depth 12
  [System.IO.File]::WriteAllText($pkgJson, $out, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "backup -> $backup"
  Write-Host 'dependency removed: dsh-ticker-bridge'
}

Write-Host 'Restart DeepSeek Harness to finish.'
