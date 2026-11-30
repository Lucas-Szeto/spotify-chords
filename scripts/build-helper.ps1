# Builds the audio-capture helper (used by "Detect from song") into companion\bin.
# Optional: without a .NET 6+ SDK it's skipped, and everything else still works.
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..')

$dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
$sdks = if ($dotnet) { & dotnet --list-sdks 2>$null } else { @() }
$hasSdk = @($sdks | Where-Object { $_ -match '^(\d+)\.' -and [int]$Matches[1] -ge 6 }).Count -gt 0
if (-not $hasSdk) {
  Write-Host 'Skipping the tuning-detection helper: no .NET 6+ SDK found.' -ForegroundColor Yellow
  Write-Host 'Everything else works; to enable "Detect from song", install the .NET SDK and run: npm run build-helper'
  exit 0
}

& dotnet publish (Join-Path $root 'audio-capture') -c Release -r win-x64 --self-contained false `
  -p:PublishSingleFile=true -o (Join-Path $root 'companion\bin') --nologo -v quiet
if ($LASTEXITCODE -ne 0) { throw "Building the audio helper failed (dotnet exit code $LASTEXITCODE)." }
Write-Host 'Built companion\bin\audio-capture.exe' -ForegroundColor Green
