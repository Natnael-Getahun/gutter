# Gutter launcher for Windows (PowerShell).
# Checks Node 20+, starts the local server on 127.0.0.1, waits for readiness
# and opens installed Edge or Chrome in app mode with a dedicated profile.
# No administrator rights or installer are required.
# Static-reviewed on Linux; not executed on a Windows host in this environment.

$ErrorActionPreference = 'Stop'

$Root = $null
$Candidates = @($PSScriptRoot, (Join-Path $PSScriptRoot '..\..'))
if ($env:GUTTER_DATA_DIR) { $Candidates += $env:GUTTER_DATA_DIR }
foreach ($c in $Candidates) {
  if ($c -and (Test-Path (Join-Path $c 'app\shell\serve.mjs')) -and (Test-Path (Join-Path $c 'dist'))) {
    $Root = (Resolve-Path $c).Path
    break
  }
}
if (-not $Root) {
  Write-Error "Gutter: cannot find app\shell\serve.mjs and dist\. Run 'npm run build' in the repository or set GUTTER_DATA_DIR."
  exit 1
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error "Gutter: Node.js 20 or newer is required but 'node' was not found in PATH."
  exit 1
}
$nodeMajor = & node -e "process.stdout.write(String(Number(process.versions.node.split('.')[0])))"
if ([int]$nodeMajor -lt 20) {
  Write-Error "Gutter: Node.js 20 or newer is required (found $(& node --version))."
  exit 1
}

$Port = if ($env:GUTTER_PORT) { $env:GUTTER_PORT } else { '4173' }
$Profile = if ($env:GUTTER_PROFILE) { $env:GUTTER_PROFILE } else { Join-Path $env:LOCALAPPDATA 'Gutter\profile' }
$NoBrowser = ($env:GUTTER_NO_BROWSER -eq '1') -or ($args -contains '--server-only')

function Find-GutterBrowser {
  if ($env:CHROME_PATH -and (Test-Path $env:CHROME_PATH)) { return $env:CHROME_PATH }
  $paths = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
  )
  foreach ($p in $paths) {
    if ($p -and (Test-Path $p)) { return $p }
  }
  return $null
}

$browser = $null
if (-not $NoBrowser) {
  $browser = Find-GutterBrowser
  if (-not $browser) {
    Write-Error "Gutter: no installed Edge or Chrome found. Install one or set CHROME_PATH; use --server-only to run just the server."
    exit 1
  }
}

$env:PORT = $Port
$server = Start-Process -FilePath $nodeCmd.Source -ArgumentList @('app/shell/serve.mjs') -WorkingDirectory $Root -WindowStyle Hidden -PassThru
try {
  $ready = $false
  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $deadline) {
    try {
      $res = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 2
      if ($res.StatusCode -eq 200) { $ready = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 200
  }
  if (-not $ready) {
    Write-Error "Gutter: the local server did not answer on http://127.0.0.1:$Port/."
    exit 1
  }
  $url = "http://127.0.0.1:$Port/"
  Write-Host "Gutter: $url"
  if ($NoBrowser) {
    Write-Host "Server only (profile: $Profile). Press Ctrl+C to stop."
    Wait-Process -Id $server.Id
    exit 0
  }
  New-Item -ItemType Directory -Force -Path $Profile | Out-Null
  # Windows PowerShell 5.1 joins ArgumentList elements with spaces without
  # quoting each element, so quote the profile value inside the argument itself.
  $profileArg = $Profile
  if ($profileArg.EndsWith('\')) { $profileArg = $profileArg + '\' }
  $browserArgs = @(
    "--app=$url",
    "--user-data-dir=`"$profileArg`"",
    '--class=Gutter',
    '--no-first-run',
    '--no-default-browser-check'
  )
  $browserProc = Start-Process -FilePath $browser -ArgumentList $browserArgs -PassThru
  Wait-Process -Id $browserProc.Id
} finally {
  if ($server -and -not $server.HasExited) {
    Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
  }
}
