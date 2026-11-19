# Spotify Chords tray app: runs the companion without a console window and shows a
# system tray icon with its status. Restarts the companion if it crashes.
# Launched at login by scripts\tray.vbs (see scripts\autostart.ps1).
# -SelfTest: clicks Restart after 20 s and Quit after 40 s (used to test the menu handlers).
param([switch]$SelfTest)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

$Root = Resolve-Path (Join-Path $PSScriptRoot '..')
$CompanionDir = Join-Path $Root 'companion'
$DataDir = Join-Path $CompanionDir 'data'
$LogFile = Join-Path $DataDir 'companion.log'
$Api = 'http://127.0.0.1:7123/api'
$StartupLink = Join-Path ([Environment]::GetFolderPath('Startup')) 'Spotify Chords.lnk'

# One tray per user session.
$mutex = New-Object System.Threading.Mutex($false, 'Local\SpotifyChordsTray')
if (-not $mutex.WaitOne(0)) { exit 0 }

New-Item -ItemType Directory -Force $DataDir | Out-Null

# ---- icon ------------------------------------------------------------------
function New-PickIcon([System.Drawing.Color]$color) {
  $bmp = New-Object System.Drawing.Bitmap 32, 32
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear([System.Drawing.Color]::Transparent)
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddBezier(16, 31, 6, 23, 1, 13, 3, 7)
  $path.AddBezier(3, 7, 7, 0, 25, 0, 29, 7)
  $path.AddBezier(29, 7, 31, 13, 26, 23, 16, 31)
  $path.CloseFigure()
  $g.FillPath((New-Object System.Drawing.SolidBrush $color), $path)
  $font = New-Object System.Drawing.Font('Segoe UI Symbol', 13, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $fmt = New-Object System.Drawing.StringFormat
  $fmt.Alignment = 'Center'; $fmt.LineAlignment = 'Center'
  $g.DrawString([string][char]0x266B, $font, [System.Drawing.Brushes]::Black, (New-Object System.Drawing.RectangleF(0, 1, 32, 24)), $fmt)
  $g.Dispose()
  [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}
$IconOk = New-PickIcon ([System.Drawing.Color]::FromArgb(30, 215, 96))
$IconBusy = New-PickIcon ([System.Drawing.Color]::FromArgb(245, 176, 65))
$IconDown = New-PickIcon ([System.Drawing.Color]::FromArgb(150, 150, 150))

# ---- companion process -------------------------------------------------------
$script:proc = $null
$script:quitting = $false
$script:restarts = New-Object System.Collections.Generic.List[datetime]
$script:gaveUp = $false
$script:external = $false

function Write-TrayLog([string]$line) {
  # Best effort: the running companion holds companion.log open.
  try { Add-Content -Path $LogFile -Value $line -ErrorAction Stop } catch { }
}

function Test-Port {
  try { Invoke-RestMethod -Uri "$Api/health" -TimeoutSec 2 | Out-Null; $true } catch { $false }
}

function Start-Companion {
  if ($script:proc -and -not $script:proc.HasExited) { return }
  if (Test-Port) { $script:external = $true; return } # someone already runs it (e.g. `npm start`)
  $script:external = $false
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) { Show-Balloon 'Node.js not found' 'Install Node.js 22.13+ and make sure it is on PATH.' 'Error'; return }
  if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 2MB) { Move-Item $LogFile "$LogFile.old" -Force }
  Write-TrayLog "`r`n===== $(Get-Date -Format s) starting companion ====="
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $env:ComSpec
  $psi.Arguments = "/d /c `"`"$node`" --disable-warning=ExperimentalWarning src\server.js >> `"$LogFile`" 2>&1`""
  $psi.WorkingDirectory = $CompanionDir
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $script:proc = [System.Diagnostics.Process]::Start($psi)
}

function Stop-Companion {
  if ($script:proc -and -not $script:proc.HasExited) {
    # Kill the whole tree: cmd -> node -> (headless Edge, if the fallback is running)
    & taskkill.exe /PID $script:proc.Id /T /F | Out-Null
  }
  $script:proc = $null
}

# ---- tray UI -----------------------------------------------------------------
$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $IconBusy
$tray.Text = 'Spotify Chords - starting'
$tray.Visible = $true

function Show-Balloon($title, $text, $kind = 'Info') {
  $tray.BalloonTipTitle = $title
  $tray.BalloonTipText = $text
  $tray.BalloonTipIcon = $kind
  $tray.ShowBalloonTip(5000)
}

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miStatus = $menu.Items.Add('Starting...'); $miStatus.Enabled = $false
$miQueue = $menu.Items.Add(''); $miQueue.Enabled = $false; $miQueue.Visible = $false
$menu.Items.Add('-') | Out-Null
$miRestart = $menu.Items.Add('Restart companion')
$miLog = $menu.Items.Add('Open log')
$miFolder = $menu.Items.Add('Open project folder')
$menu.Items.Add('-') | Out-Null
$miStartup = $menu.Items.Add('Start with Windows')
$miQuit = $menu.Items.Add('Quit')
$tray.ContextMenuStrip = $menu

$miRestart.add_Click({
  $script:gaveUp = $false; $script:restarts.Clear()
  Stop-Companion; Start-Sleep -Milliseconds 500; Start-Companion; Update-Status
})
$miLog.add_Click({ if (Test-Path $LogFile) { Start-Process notepad.exe $LogFile } })
$miFolder.add_Click({ Start-Process explorer.exe $Root })
$miStartup.add_Click({
  $arg = if (Test-Path $StartupLink) { '-Remove' } else { '-NoStart' }
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'autostart.ps1') $arg | Out-Null
  $miStartup.Checked = Test-Path $StartupLink
})
$miQuit.add_Click({
  $script:quitting = $true
  $timer.Stop()
  Stop-Companion
  $tray.Visible = $false
  $tray.Dispose()
  [System.Windows.Forms.Application]::ExitThread()
})
$menu.add_Opening({ $miStartup.Checked = Test-Path $StartupLink })
$tray.add_MouseDoubleClick({ Start-Process notepad.exe $LogFile })

function Set-Tip([string]$text) {
  if ($text.Length -gt 63) { $text = $text.Substring(0, 60) + '...' } # NotifyIcon.Text limit
  $tray.Text = $text
}

function Update-Status {
  $q = $null
  try { $q = Invoke-RestMethod -Uri "$Api/queue" -TimeoutSec 2 } catch { }
  if ($q) {
    $who = if ($script:external) { ' (started elsewhere)' } else { '' }
    $paused = $q.pausedUntil -ne $null
    $tray.Icon = if ($paused) { $IconBusy } else { $IconOk }
    $miStatus.Text = "Companion running$who"
    $detail = "$($q.ok) ready, $($q.pending) queued, $($q.nomatch) not found"
    if ($paused) { $detail += ' - prefetch paused (UG blocking)' }
    elseif ($q.current) { $detail += " - fetching $($q.current.title)" }
    $miQueue.Text = $detail; $miQueue.Visible = $true
    Set-Tip "Spotify Chords: $($q.ok) ready, $($q.pending) queued$(if ($paused) { ', paused' })"
  } else {
    $tray.Icon = $IconDown
    $miQueue.Visible = $false
    if ($script:gaveUp) { $miStatus.Text = 'Companion keeps crashing - see log'; Set-Tip 'Spotify Chords: stopped (crashing, see log)' }
    else { $miStatus.Text = 'Companion starting...'; Set-Tip 'Spotify Chords: starting' }
  }
}

# Watchdog: restart on crash (max 5 times in 5 minutes), and take over if an
# externally started companion goes away.
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.add_Tick({ try { Invoke-Watchdog } catch { Write-TrayError $_ } })

function Write-TrayError($err) {
  # An exception escaping a WinForms handler would end the tray app; log it instead.
  try { Add-Content -Path (Join-Path $DataDir 'tray-errors.log') -Value "$(Get-Date -Format s) $($err.Exception.Message) @ $($err.InvocationInfo.PositionMessage)" } catch { }
}

function Invoke-Watchdog {
  if ($script:quitting) { return }
  $ownDead = (-not $script:proc) -or $script:proc.HasExited
  if ($ownDead -and -not $script:gaveUp -and -not (Test-Port)) {
    if ($script:proc) { # it was ours and it died
      $now = Get-Date
      $script:restarts.Add($now)
      $recent = @($script:restarts | Where-Object { ($now - $_).TotalMinutes -lt 5 })
      if ($recent.Count -gt 5) {
        $script:gaveUp = $true; $script:proc = $null
        Show-Balloon 'Spotify Chords companion keeps crashing' 'Right-click the tray icon > Open log to see why, then Restart.' 'Error'
        Update-Status
        return
      }
      Write-TrayLog "===== $(Get-Date -Format s) companion exited (code $($script:proc.ExitCode)); restarting ====="
    }
    Start-Companion
  }
  Update-Status
}

if ($SelfTest) {
  # Markers go to their own file: companion.log is held open by the running companion.
  $script:testLog = Join-Path $DataDir 'tray-selftest.log'
  $script:testTicks = 0
  $testTimer = New-Object System.Windows.Forms.Timer
  $testTimer.Interval = 1000
  $testTimer.add_Tick({
    $script:testTicks++
    if ($script:testTicks -eq 20) { Add-Content $script:testLog "$(Get-Date -Format s) Restart (pid $($script:proc.Id))"; $miRestart.PerformClick(); Add-Content $script:testLog "$(Get-Date -Format s) restarted as pid $($script:proc.Id)" }
    if ($script:testTicks -eq 40) { Add-Content $script:testLog "$(Get-Date -Format s) Quit"; $testTimer.Stop(); $miQuit.PerformClick() }
  })
  $testTimer.Start()
}

Start-Companion
$timer.Start()
Update-Status
$ctx = New-Object System.Windows.Forms.ApplicationContext
[System.Windows.Forms.Application]::Run($ctx)
$mutex.ReleaseMutex()
