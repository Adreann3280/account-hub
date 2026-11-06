param(
  [Parameter(Mandatory=$true)][string]$InputPath,
  [Parameter(Mandatory=$true)][string]$OutputPath,
  [long]$MaxBytes = 10485760
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$source = $null
try {
  if ([IO.Path]::GetFullPath($InputPath) -eq [IO.Path]::GetFullPath($OutputPath)) { throw 'Output must differ from original' }
  if ([IO.File]::Exists($OutputPath)) { throw 'Output already exists' }
  $source = [Drawing.Image]::FromFile($InputPath)
  if (($source.Width * [long]$source.Height) -gt 100000000) { throw 'Image exceeds 100 million pixels' }
  $originalWidth = $source.Width; $originalHeight = $source.Height
  $raw = $source.RawFormat.Guid
  $png = $raw -eq [Drawing.Imaging.ImageFormat]::Png.Guid
  if (!$png -and $raw -ne [Drawing.Imaging.ImageFormat]::Jpeg.Guid -and $raw -ne [Drawing.Imaging.ImageFormat]::Bmp.Guid) { throw 'Only static JPEG PNG BMP supported' }
  try {
    if ($source.PropertyIdList -contains 274) {
      $orientation = [BitConverter]::ToUInt16($source.GetPropertyItem(274).Value, 0)
      $rotations = @{ 2='RotateNoneFlipX'; 3='Rotate180FlipNone'; 4='Rotate180FlipX'; 5='Rotate90FlipX'; 6='Rotate90FlipNone'; 7='Rotate270FlipX'; 8='Rotate270FlipNone' }
      if ($rotations.ContainsKey([int]$orientation)) { $source.RotateFlip([Enum]::Parse([Drawing.RotateFlipType], $rotations[[int]$orientation])) }
    }
  } catch { throw "EXIF orientation failed: $($_.Exception.Message)" }
  $scale = [Math]::Min(1.0, 4096.0 / [Math]::Max($source.Width, $source.Height))
  $jpegCodec = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object MimeType -eq 'image/jpeg'
  $finished = $false
  for ($attempt = 0; $attempt -lt 14; $attempt++) {
    $width = [Math]::Max(1, [int][Math]::Floor($source.Width * $scale))
    $height = [Math]::Max(1, [int][Math]::Floor($source.Height * $scale))
    $bitmap = New-Object Drawing.Bitmap($width, $height, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = $null
    try {
      $graphics = [Drawing.Graphics]::FromImage($bitmap)
      $graphics.Clear([Drawing.Color]::Transparent)
      $graphics.CompositingMode = [Drawing.Drawing2D.CompositingMode]::SourceCopy
      $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $graphics.DrawImage($source, (New-Object Drawing.Rectangle(0, 0, $width, $height)), 0, 0, $source.Width, $source.Height, [Drawing.GraphicsUnit]::Pixel)
      if ($png) { $bitmap.Save($OutputPath, [Drawing.Imaging.ImageFormat]::Png) }
      else {
        $parameters = New-Object Drawing.Imaging.EncoderParameters(1)
        try {
          $parameters.Param[0] = New-Object Drawing.Imaging.EncoderParameter([Drawing.Imaging.Encoder]::Quality, [long]85)
          $bitmap.Save($OutputPath, $jpegCodec, $parameters)
        } finally { $parameters.Dispose() }
      }
    } finally { if ($graphics) { $graphics.Dispose() }; $bitmap.Dispose() }
    if ((Get-Item -LiteralPath $OutputPath).Length -le $MaxBytes) { $finished = $true; break }
    [IO.File]::Delete($OutputPath)
    $scale *= 0.75
  }
  if (!$finished) { throw 'Unable to resize within byte limit' }
  @{ width=$width; height=$height; originalWidth=$originalWidth; originalHeight=$originalHeight } | ConvertTo-Json -Compress
} finally { if ($source) { $source.Dispose() } }
