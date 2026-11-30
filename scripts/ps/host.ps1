# AccountHub / Photoshop COM host
#
# MUST stay pure ASCII: Windows PowerShell 5.1 reads .ps1 files as ANSI (GBK on a
# Chinese Windows) when there is no BOM, so any non-ASCII byte in this file can
# break parsing ("The string is missing the terminator"). All Chinese text lives
# in the JSON result file produced by the JSX, never in this script.
#
# Usage:
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass ^
#       -File host.ps1 -Script <op.jsx> -Result <result.json> [-AttachOnly]
#
# Output: exactly one line, "PS-ENVELOPE {json}". Exit codes:
#   0 ran         2 no running instance (attached required)
#   3 cannot launch   4 DoJavaScript failed
param(
  [Parameter(Mandatory = $true)][string]$Script,
  [string]$Result = '',
  [switch]$AttachOnly
)

$ErrorActionPreference = 'Stop'

function Write-Envelope([hashtable]$data) {
  $json = ($data | ConvertTo-Json -Compress -Depth 5)
  [Console]::Out.WriteLine('PS-ENVELOPE ' + $json)
}

if (-not (Test-Path -LiteralPath $Script)) {
  Write-Envelope @{ ok = $false; stage = 'read'; error = 'script file not found' }
  exit 5
}

$app = $null
$attached = $true

# 1) Prefer an already running Photoshop. Marshal.GetActiveObject only exists in
#    Windows PowerShell 5.1 (pwsh 7 removed it), which is why the caller must not
#    use pwsh here.
try {
  $app = [Runtime.InteropServices.Marshal]::GetActiveObject('Photoshop.Application')
} catch {
  $app = $null
}

# With multiple installations, the default ProgID can point to a version that
# is closed while a different version is already registered as running.
if ($null -eq $app) {
  $versionedProgIds = [Microsoft.Win32.Registry]::ClassesRoot.GetSubKeyNames() |
    Where-Object { $_ -match '^Photoshop\.Application\.\d+$' } |
    Sort-Object { [int]($_.Split('.')[-1]) } -Descending
  foreach ($progId in $versionedProgIds) {
    try {
      $app = [Runtime.InteropServices.Marshal]::GetActiveObject($progId)
      if ($null -ne $app) { break }
    } catch {
      $app = $null
    }
  }
}

if ($null -eq $app) {
  if ($AttachOnly) {
    Write-Envelope @{ ok = $false; stage = 'attach'; error = 'no running Photoshop instance' }
    exit 2
  }
  $attached = $false
  try {
    $app = New-Object -ComObject 'Photoshop.Application'
  } catch {
    Write-Envelope @{ ok = $false; stage = 'launch'; error = $_.Exception.Message }
    exit 3
  }
}

$version = ''
try { $version = [string]$app.Version } catch { $version = '' }

# DialogModes.NO = 3: never let Photoshop open a modal dialog, otherwise the COM
# call blocks forever and the Node side can only kill this process.
try { $app.DisplayDialogs = 3 } catch { }

$code = [IO.File]::ReadAllText($Script, [Text.Encoding]::UTF8)

$called = $false
$message = ''
try {
  $null = $app.DoJavaScript($code, [Type]::Missing, 1)
  $called = $true
} catch {
  $message = $_.Exception.Message
  try {
    $null = $app.DoJavaScript($code, $null)
    $called = $true
    $message = ''
  } catch {
    $message = $_.Exception.Message
    try {
      $null = $app.DoJavaScript($code)
      $called = $true
      $message = ''
    } catch {
      $message = $_.Exception.Message
    }
  }
}

$hasResult = $false
if ($Result -ne '') {
  $hasResult = Test-Path -LiteralPath $Result
}

$envelope = @{
  ok       = $called
  attached = $attached
  version  = $version
  result   = $hasResult
  stage    = 'run'
}
if (-not $called) { $envelope['error'] = $message }
Write-Envelope $envelope

if (-not $called) { exit 4 }
exit 0
