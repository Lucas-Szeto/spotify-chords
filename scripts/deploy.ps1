# Copies the Chords custom app into Spicetify and re-applies it (Spotify restarts).
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot '..\custom-app\chords'
$dst = Join-Path $env:APPDATA 'spicetify\CustomApps\chords'
$spicetify = Join-Path $env:LOCALAPPDATA 'spicetify\spicetify.exe'
if (-not (Test-Path $spicetify)) { throw "Spicetify not found at $spicetify" }

New-Item -ItemType Directory -Force $dst | Out-Null
Copy-Item (Join-Path $src '*') $dst -Force
Write-Host "Copied Chords app to $dst"

& $spicetify config custom_apps chords | Out-Null
& $spicetify apply
if ($LASTEXITCODE -ne 0) { throw "spicetify apply failed ($LASTEXITCODE)" }
