param(
    [string]$ImagePath,
    [switch]$Status
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Write-Result($Value) {
    [Console]::Out.WriteLine(($Value | ConvertTo-Json -Depth 8 -Compress))
}

function Wait-WindowsOperation($Operation, [Type]$ResultType) {
    $method = $script:asTask.MakeGenericMethod([Type[]]@($ResultType))
    $task = $method.Invoke($null, @($Operation))
    if (-not $task.Wait(20000)) {
        throw '本机文字识别超时，请缩小图片后重试'
    }
    return $task.Result
}

$stream = $null
$bitmap = $null
$languages = @()

try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
    $null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]

    $script:asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and
        $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    } | Select-Object -First 1
    if ($null -eq $script:asTask) { throw 'Windows 文字识别组件无法加载' }

    $languages = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
    $maxDimension = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
    if (-not $languages.Count) { throw 'Windows 尚未安装可用的文字识别语言' }

    $language = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | Where-Object {
        $_.LanguageTag -like 'zh-Hans*'
    } | Select-Object -First 1
    if ($null -ne $language) {
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
    } else {
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    }
    if ($null -eq $engine) { throw 'Windows 无法创建本机文字识别引擎' }

    if ($Status) {
        Write-Result @{ ok = $true; available = $true; languages = $languages;
            language = $engine.RecognizerLanguage.LanguageTag; maxImageDimension = $maxDimension }
        exit 0
    }

    if (-not $ImagePath -or -not [IO.Path]::IsPathRooted($ImagePath) -or
        -not (Test-Path -LiteralPath $ImagePath -PathType Leaf)) {
        throw '请选择存在的本机截图文件，并提供完整路径'
    }
    $imageFile = Get-Item -LiteralPath $ImagePath
    if ($imageFile.Length -gt 32MB) { throw '截图文件超过 32 MB，请缩小后重试' }

    $file = Wait-WindowsOperation ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imageFile.FullName)) ([Windows.Storage.StorageFile])
    $stream = Wait-WindowsOperation ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $decoder = Wait-WindowsOperation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $width = [double]$decoder.PixelWidth
    $height = [double]$decoder.PixelHeight
    if ($width -le 0 -or $height -le 0) { throw '截图没有有效的图像尺寸' }

    $scale = [Math]::Min(1.0, $maxDimension / [Math]::Max($width, $height))
    $transform = New-Object Windows.Graphics.Imaging.BitmapTransform
    $transform.ScaledWidth = [uint32][Math]::Max(1, [Math]::Floor($width * $scale))
    $transform.ScaledHeight = [uint32][Math]::Max(1, [Math]::Floor($height * $scale))
    $bitmap = Wait-WindowsOperation ($decoder.GetSoftwareBitmapAsync(
        [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
        [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied,
        $transform,
        [Windows.Graphics.Imaging.ExifOrientationMode]::IgnoreExifOrientation,
        [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage
    )) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $recognized = Wait-WindowsOperation ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $scaleX = $width / $bitmap.PixelWidth
    $scaleY = $height / $bitmap.PixelHeight

    $lines = @($recognized.Lines | ForEach-Object {
        $line = $_
        $words = @($line.Words | ForEach-Object {
            $rect = $_.BoundingRect
            [pscustomobject]@{ text = $_.Text;
                left = [Math]::Round($rect.X * $scaleX, 2);
                top = [Math]::Round($rect.Y * $scaleY, 2);
                right = [Math]::Round(($rect.X + $rect.Width) * $scaleX, 2);
                bottom = [Math]::Round(($rect.Y + $rect.Height) * $scaleY, 2) }
        })
        if ($words.Count) {
            [pscustomobject]@{ text = $line.Text; words = $words;
                left = ($words | Measure-Object -Property left -Minimum).Minimum;
                top = ($words | Measure-Object -Property top -Minimum).Minimum;
                right = ($words | Measure-Object -Property right -Maximum).Maximum;
                bottom = ($words | Measure-Object -Property bottom -Maximum).Maximum }
        }
    })
    Write-Result @{ ok = $true; available = $true; languages = $languages;
        language = $engine.RecognizerLanguage.LanguageTag; width = $width; height = $height;
        textAngle = $recognized.TextAngle; lines = $lines }
} catch {
    Write-Result @{ ok = $false; available = $false; languages = $languages;
        code = 'PHONE_OCR_FAILED'; error = '本机截图文字识别失败，' + $_.Exception.GetBaseException().Message }
    exit 1
} finally {
    if ($null -ne $bitmap) { $bitmap.Dispose() }
    if ($null -ne $stream) { $stream.Dispose() }
}
