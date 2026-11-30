# AccountHub / mock export compositor
#
# Draws the mock document's visible image layers onto a canvas so that
# "export" produces a real PNG/JPEG even when no Photoshop is available.
# MUST stay pure ASCII (Windows PowerShell 5.1 reads BOM-less .ps1 as ANSI).
#
#   powershell.exe -NoProfile -File compose.ps1 -Spec "<json>"
#       json: { width, height, out, format: "png"|"jpeg",
#               layers: [ { path, x, y, w, h, opacity } ] }
param(
  [Parameter(Mandatory = $true)][string]$Spec
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$job = $Spec | ConvertFrom-Json
$width = [int]$job.width
$height = [int]$job.height
if ($width -le 0 -or $height -le 0) { throw 'invalid canvas size' }

$bitmap = New-Object System.Drawing.Bitmap($width, $height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
$graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$graphics.Clear([System.Drawing.Color]::White)

try {
  foreach ($layer in $job.layers) {
    if (-not $layer.path) { continue }
    if (-not (Test-Path -LiteralPath $layer.path)) { continue }
    $image = $null
    try {
      $image = [System.Drawing.Image]::FromFile([string]$layer.path)
      $dw = [math]::Max(1, [int]$layer.w)
      $dh = [math]::Max(1, [int]$layer.h)
      $rect = New-Object System.Drawing.Rectangle -ArgumentList ([int]$layer.x), ([int]$layer.y), $dw, $dh
      $alpha = 1.0
      if ($null -ne $layer.opacity) { $alpha = [double]$layer.opacity / 100.0 }
      if ($alpha -gt 1) { $alpha = 1 }
      if ($alpha -lt 0) { $alpha = 0 }
      if ($alpha -ge 0.999) {
        $graphics.DrawImage($image, $rect)
      } else {
        $matrix = New-Object System.Drawing.Imaging.ColorMatrix
        $matrix.Matrix33 = [single]$alpha
        $attributes = New-Object System.Drawing.Imaging.ImageAttributes
        $attributes.SetColorMatrix($matrix)
        $graphics.DrawImage($image, $rect, 0, 0, $image.Width, $image.Height, [System.Drawing.GraphicsUnit]::Pixel, $attributes)
        $attributes.Dispose()
      }
    } finally {
      if ($null -ne $image) { $image.Dispose() }
    }
  }

  $format = [System.Drawing.Imaging.ImageFormat]::Png
  if ($job.format -eq 'jpeg') { $format = [System.Drawing.Imaging.ImageFormat]::Jpeg }
  $outDir = [System.IO.Path]::GetDirectoryName([string]$job.out)
  if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  }
  $bitmap.Save([string]$job.out, $format)
} finally {
  $graphics.Dispose()
  $bitmap.Dispose()
}

Write-Output ('COMPOSE-OK ' + $job.out)
