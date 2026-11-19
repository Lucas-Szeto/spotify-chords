# Adds (or with -Remove, removes) a Startup-folder shortcut that launches the
# Spotify Chords tray app at login. No admin rights needed.
#   -NoStart   install without launching the tray app now
param([switch]$Remove, [switch]$NoStart)
$ErrorActionPreference = 'Stop'

$link = Join-Path ([Environment]::GetFolderPath('Startup')) 'Spotify Chords.lnk'
$vbs = (Resolve-Path (Join-Path $PSScriptRoot 'tray.vbs')).Path

if ($Remove) {
  if (Test-Path $link) { Remove-Item $link -Force; Write-Host "Removed $link" }
  else { Write-Host 'Autostart was not installed.' }
  Write-Host 'The tray app keeps running until you choose Quit from its menu.'
  exit 0
}

$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($link)
$s.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$s.Arguments = "`"$vbs`""
$s.WorkingDirectory = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$s.Description = 'Spotify Chords companion (system tray)'
$s.Save()
Write-Host "Installed: $link"

if (-not $NoStart) {
  Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList "`"$vbs`""
  Write-Host 'Tray app started (look for the green pick icon; it may be under the ^ overflow arrow).'
}
