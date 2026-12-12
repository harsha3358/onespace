# OneSpace installer for Windows. Run by "Install OneSpace.cmd" - double-click that, not this.
# Puts OneSpace in your user folder, starts it (and at every login), and shows the code to scan with your phone.
param(
  [string]$Dest = (Join-Path $env:USERPROFILE 'OneSpace'),
  [int]$Port = 8750,
  [switch]$NoShortcuts,   # for testing: don't touch the Startup folder or the Desktop
  [switch]$NoPause
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Host.UI.RawUI.WindowTitle = 'Install OneSpace'
$src = Split-Path $PSScriptRoot   # the OneSpace folder this installer sits in

function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }
function Done($code) { if (-not $NoPause) { Write-Host ''; Read-Host 'Press Enter to close' | Out-Null }; exit $code }
function Fail($text) { Say ''; Say $text 'Red'; Done 1 }
function Test-Up { try { Invoke-WebRequest "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 2 | Out-Null; $true } catch { $false } }
function Shortcut($path, $target, $arguments, $workdir, $icon, $style = 1) {
  $s = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
  $s.TargetPath = $target; $s.Arguments = $arguments; $s.WorkingDirectory = $workdir; $s.WindowStyle = $style
  if ($icon -and (Test-Path $icon)) { $s.IconLocation = $icon }
  $s.Save()
}

Say ''
Say '  OneSpace - your own private file cloud' 'Cyan'
Say '  ----------------------------------------' 'Cyan'
Say ''
if (-not (Test-Path (Join-Path $src 'serve.py'))) { Fail "Can't find the OneSpace files. Keep 'Install OneSpace' next to the 'OneSpace' folder it came with." }

# --- Already set up on this laptop somewhere else? Don't make a second, empty copy. -------------
$startupLnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'OneSpace.lnk'
if (-not $NoShortcuts -and (Test-Path $startupLnk)) {
  $existing = (New-Object -ComObject WScript.Shell).CreateShortcut($startupLnk).Arguments.Trim().Trim('"')
  $existingDir = if ($existing) { Split-Path $existing } else { $null }
  if ($existingDir -and (Test-Path (Join-Path $existingDir 'data\onespace.db')) -and
      ((Resolve-Path $existingDir).Path.TrimEnd('\') -ne [IO.Path]::GetFullPath($Dest).TrimEnd('\'))) {
    Say "OneSpace is already set up on this laptop, in:" 'Yellow'
    Say "  $existingDir" 'Yellow'
    Say 'Your files stay there - nothing was changed. Opening the page to connect your phone...'
    if (-not (Test-Up)) { Start-Process -FilePath (New-Object -ComObject WScript.Shell).CreateShortcut($startupLnk).TargetPath -ArgumentList "`"$existing`"" -WindowStyle Hidden }
    for ($i = 0; $i -lt 60 -and -not (Test-Up); $i++) { Start-Sleep 2 }
    Start-Process "http://localhost:$Port/connect"
    Done 0
  }
}

# --- 1. Python ---------------------------------------------------------------------------------
function Find-Python {
  $c = @()
  $c += @(Get-Command python.exe -All -ErrorAction SilentlyContinue | Where-Object { $_.Source -notlike '*\WindowsApps\*' } | ForEach-Object Source)
  if (Get-Command py.exe -ErrorAction SilentlyContinue) { try { $c += @(& py.exe -3 -c "import sys;print(sys.executable)" 2>$null) } catch {} }
  $c += @(Get-ChildItem "$env:LOCALAPPDATA\Programs\Python\Python3*\python.exe", "$env:ProgramFiles\Python3*\python.exe" -ErrorAction SilentlyContinue |
          Sort-Object FullName -Descending | ForEach-Object FullName)
  foreach ($p in $c) {
    if ($p -and (Test-Path $p) -and (Test-Path (Join-Path (Split-Path $p) 'pythonw.exe'))) {
      try { if ((& $p -c "import sys;print(sys.version_info>=(3,10))" 2>$null) -eq 'True') { return $p } } catch {}
    }
  }
  return $null
}
Say '[1/5] Checking for Python...'
$python = Find-Python
if (-not $python) {
  if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
    Say '      Python is not installed. Installing it now (free, from the official Python release)...' 'Yellow'
    & winget.exe install -e --id Python.Python.3.12 --scope user --silent --accept-package-agreements --accept-source-agreements | Out-Host
    $python = Find-Python
  }
  if (-not $python) {
    Start-Process 'https://www.python.org/downloads/windows/'
    Fail ("OneSpace needs Python (free). The download page is opening now.`n" +
          "Install it, ticking 'Add python.exe to PATH' on the first screen, then double-click 'Install OneSpace' again.")
  }
}
Say "      Found $python" 'DarkGray'
$pythonw = Join-Path (Split-Path $python) 'pythonw.exe'

# --- 2. Copy OneSpace (your data folder is never touched) --------------------------------------
Say "[2/5] Putting OneSpace in $Dest ..."
$wasRunning = Test-Up
if ($wasRunning) {  # updating: stop the old copy so the new files are used
  $pidLine = netstat -ano | Select-String "127.0.0.1:$Port\s.*LISTENING" | Select-Object -First 1
  if ($pidLine) { $procId = ($pidLine.ToString() -split '\s+')[-1]; Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue; Start-Sleep 1 }
}
New-Item -ItemType Directory -Force $Dest | Out-Null
& robocopy.exe $src $Dest /E /XD data __pycache__ /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { Fail "Copying failed (robocopy code $LASTEXITCODE)." }
Set-Content -Path (Join-Path $Dest 'pythonw.txt') -Value $pythonw -Encoding ASCII

# --- 3. What OneSpace needs ----------------------------------------------------------------------
Say '[3/5] Installing what OneSpace needs (one time, needs internet)...'
$have = $false
try { & $python -c "import fastapi, uvicorn, cryptography, httpx" 2>$null; $have = ($LASTEXITCODE -eq 0) } catch {}
if (-not $have) {
  & $python -m pip install --disable-pip-version-check -q -r (Join-Path $Dest 'requirements.txt') 2>&1 | Out-Host
  if ($LASTEXITCODE -ne 0) { & $python -m pip install --user --disable-pip-version-check -q -r (Join-Path $Dest 'requirements.txt') 2>&1 | Out-Host }
  if ($LASTEXITCODE -ne 0) { Fail 'Could not install what OneSpace needs. Check the internet connection and run the installer again.' }
}

# --- 4. Shortcuts: start at login + Desktop icon --------------------------------------------------
$icon = Join-Path $Dest 'onespace.ico'
if (-not $NoShortcuts) {
  Say '[4/5] Making OneSpace start by itself when you log in, and adding a Desktop icon...'
  Shortcut $startupLnk $pythonw "`"$Dest\autostart.py`"" $Dest $icon
  $desktop = [Environment]::GetFolderPath('Desktop')
  Shortcut (Join-Path $desktop 'OneSpace.lnk') $pythonw "`"$Dest\OneSpace.pyw`"" $Dest $icon
  $menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'OneSpace.lnk'   # Start menu, so it can be pinned
  Shortcut $menu $pythonw "`"$Dest\OneSpace.pyw`"" $Dest $icon
  Shortcut (Join-Path $desktop 'OneSpace - connect a phone.lnk') (Join-Path $Dest 'Connect a phone.cmd') '' $Dest $icon 7
} else { Say '[4/5] (test run: shortcuts skipped)' 'DarkGray' }

# --- 5. Start it ---------------------------------------------------------------------------------
Say '[5/5] Starting OneSpace...'
Say '      If Windows asks whether Python may use networks: tick "Private networks" and click Allow.' 'Yellow'
Say '      That is what lets your phone reach this laptop.' 'Yellow'
$env:ONESPACE_PORT = "$Port"
Start-Process -FilePath $pythonw -ArgumentList "`"$Dest\autostart.py`"" -WorkingDirectory $Dest
for ($i = 0; $i -lt 100 -and -not (Test-Up); $i++) { Start-Sleep 2 }
if (-not (Test-Up)) { Fail "OneSpace did not start. Details are in $Dest\data\server.log" }

$ip = ''
$ipFile = Join-Path $Dest 'data\tls\ip.txt'
for ($i = 0; $i -lt 10 -and -not (Test-Path $ipFile); $i++) { Start-Sleep 1 }
if (Test-Path $ipFile) { $ip = (Get-Content $ipFile -Raw).Trim() }
if (-not $NoShortcuts) { Start-Process "http://localhost:$Port/connect" }

Say ''
Say '  OneSpace is installed and running.' 'Green'
Say ''
Say "  On this laptop : double-click 'OneSpace' on the Desktop (or http://localhost:$Port)"
if ($ip) { Say "  On your phone  : scan the code on the page that just opened, or open  http://${ip}:$($Port - 1)" }
Say "  Your files are kept in $Dest\data  - back that folder up now and then."
Say '  It starts by itself whenever you log in. The phone syncs while this laptop is on.'
Done 0
