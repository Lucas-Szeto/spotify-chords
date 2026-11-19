# Copies the Chords custom app into Spicetify and re-applies it (Spotify restarts).
# Handles the common "Spotify updated itself" case by re-taking Spicetify's backup.
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot '..\custom-app\chords'
$dst = Join-Path $env:APPDATA 'spicetify\CustomApps\chords'
$spicetify = Join-Path $env:LOCALAPPDATA 'spicetify\spicetify.exe'
if (-not (Test-Path $spicetify)) { throw "Spicetify not found at $spicetify" }

function Invoke-Spicetify([string[]]$cliArgs) {
  # Spicetify writes progress to stderr; in Windows PowerShell 5.1 that becomes a
  # terminating NativeCommandError under 'Stop', so relax it for this call.
  $ErrorActionPreference = 'Continue'
  $out = & $spicetify @cliArgs 2>&1 | ForEach-Object { ("$_" -replace '\x1b\[[0-9;]*m', '') }
  $code = $LASTEXITCODE
  $out | Where-Object { $_ -match 'success|error|warning|info' } | ForEach-Object { Write-Host "  $_" }
  return @{ code = $code; text = ($out -join "`n") }
}

New-Item -ItemType Directory -Force $dst | Out-Null
Copy-Item (Join-Path $src '*') $dst -Force
Write-Host "Copied Chords app to $dst"

Invoke-Spicetify @('config', 'custom_apps', 'chords') | Out-Null
Write-Host 'Applying...'
$r = Invoke-Spicetify @('apply')
if ($r.code -eq 0) { Write-Host 'Done. Spotify restarted with the latest Chords app.' -ForegroundColor Green; exit 0 }

if ($r.text -match 'mismatch|backup') {
  Write-Host 'Spotify has updated since Spicetify was applied; re-taking the backup...'
  $c = Invoke-Spicetify @('clear')
  if ($c.code -ne 0 -and $c.text -match 'Extracted') {
    # A half-deleted scratch folder (e.g. a file briefly locked by antivirus) blocks clear.
    # It's Spicetify's working copy and is rebuilt on every apply, so it's safe to remove.
    Write-Host 'Removing a stale Spicetify working folder and retrying...'
    Remove-Item (Join-Path $env:APPDATA 'spicetify\Extracted') -Recurse -Force -ErrorAction SilentlyContinue
    Invoke-Spicetify @('clear') | Out-Null
  }
  $r = Invoke-Spicetify @('backup', 'apply')
  if ($r.code -eq 0) { Write-Host 'Done. Spotify restarted with the latest Chords app.' -ForegroundColor Green; exit 0 }
  Write-Host ''
  Write-Host 'Spicetify needs Spotify in its original state first:' -ForegroundColor Yellow
  Write-Host '  1. Reinstall Spotify from https://www.spotify.com/download (your login and settings are kept)'
  Write-Host '  2. Run: npm run deploy'
}
exit 1
