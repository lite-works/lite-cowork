[CmdletBinding()]
param(
    [string] $SourcePng = (Join-Path $PSScriptRoot 'lite-cowork-icon-source.png'),
    [string] $IconPath = (Join-Path $PSScriptRoot 'lile.ico'),
    [string] $WebPngPath = (Join-Path $PSScriptRoot '..\web\public\lite-cowork-icon.png'),
    [string] $PreviewPath
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

function Get-SourceArtworkBounds([Drawing.Bitmap] $Bitmap) {
    $background = $Bitmap.GetPixel(0, 0)
    $threshold = 4
    $borderOutliers = 0
    $lastX = $Bitmap.Width - 1
    $lastY = $Bitmap.Height - 1
    for ($x = 0; $x -lt $Bitmap.Width; $x += 32) {
        foreach ($y in @(0, $lastY)) {
            $pixel = $Bitmap.GetPixel($x, $y)
            $distance = [Math]::Max([Math]::Abs($pixel.R - $background.R), [Math]::Max([Math]::Abs($pixel.G - $background.G), [Math]::Abs($pixel.B - $background.B)))
            if ($distance -gt $threshold) { $borderOutliers++ }
        }
    }
    for ($y = 0; $y -lt $Bitmap.Height; $y += 32) {
        foreach ($x in @(0, $lastX)) {
            $pixel = $Bitmap.GetPixel($x, $y)
            $distance = [Math]::Max([Math]::Abs($pixel.R - $background.R), [Math]::Max([Math]::Abs($pixel.G - $background.G), [Math]::Abs($pixel.B - $background.B)))
            if ($distance -gt $threshold) { $borderOutliers++ }
        }
    }
    if ($borderOutliers -gt 0) { throw "Source border is not uniform; refusing to infer an optical crop ($borderOutliers samples differ)." }

    $left = $Bitmap.Width; $top = $Bitmap.Height; $right = -1; $bottom = -1
    for ($y = 0; $y -lt $Bitmap.Height; $y++) {
        for ($x = 0; $x -lt $Bitmap.Width; $x++) {
            $pixel = $Bitmap.GetPixel($x, $y)
            $distance = [Math]::Max([Math]::Abs($pixel.R - $background.R), [Math]::Max([Math]::Abs($pixel.G - $background.G), [Math]::Abs($pixel.B - $background.B)))
            if ($pixel.A -gt 8 -and $distance -gt $threshold) {
                if ($x -lt $left) { $left = $x }
                if ($x -gt $right) { $right = $x }
                if ($y -lt $top) { $top = $y }
                if ($y -gt $bottom) { $bottom = $y }
            }
        }
    }
    if ($right -lt $left -or $bottom -lt $top) { throw 'No artwork was found in the source PNG.' }
    return [Drawing.Rectangle]::FromLTRB($left, $top, $right + 1, $bottom + 1)
}

function New-SquarePngBytes([Drawing.Bitmap] $Artwork, [int] $Size) {
    $renderScale = 4
    $renderSize = $Size * $renderScale
    $highResolution = [Drawing.Bitmap]::new($renderSize, $renderSize, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $highGraphics = [Drawing.Graphics]::FromImage($highResolution)
    $highGraphics.Clear([Drawing.Color]::Transparent)
    $highGraphics.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $highGraphics.CompositingQuality = [Drawing.Drawing2D.CompositingQuality]::HighQuality
    $highGraphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $highGraphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::Half
    $radius = [float]($renderSize * 0.21)
    $diameter = 2 * $radius
    $tilePath = [Drawing.Drawing2D.GraphicsPath]::new()
    $tilePath.AddArc(0.0, 0.0, $diameter, $diameter, 180.0, 90.0)
    $tilePath.AddArc(($renderSize - $diameter), 0.0, $diameter, $diameter, 270.0, 90.0)
    $tilePath.AddArc(($renderSize - $diameter), ($renderSize - $diameter), $diameter, $diameter, 0.0, 90.0)
    $tilePath.AddArc(0.0, ($renderSize - $diameter), $diameter, $diameter, 90.0, 90.0)
    $tilePath.CloseFigure()
    $tileBrush = [Drawing.SolidBrush]::new([Drawing.Color]::White)
    $highGraphics.FillPath($tileBrush, $tilePath)
    $highGraphics.SetClip($tilePath)
    $highGraphics.DrawImage($Artwork, [Drawing.Rectangle]::new(0, 0, $renderSize, $renderSize), 0, 0, $Artwork.Width, $Artwork.Height, [Drawing.GraphicsUnit]::Pixel)
    $highGraphics.ResetClip()

    $bitmap = [Drawing.Bitmap]::new($Size, $Size, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $graphics.Clear([Drawing.Color]::Transparent)
    $graphics.CompositingMode = [Drawing.Drawing2D.CompositingMode]::SourceCopy
    $graphics.CompositingQuality = [Drawing.Drawing2D.CompositingQuality]::HighQuality
    $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::Half
    $graphics.DrawImage($highResolution, [Drawing.Rectangle]::new(0, 0, $Size, $Size), 0, 0, $renderSize, $renderSize, [Drawing.GraphicsUnit]::Pixel)
    $stream = [IO.MemoryStream]::new()
    $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
    $bytes = $stream.ToArray()
    $stream.Dispose(); $graphics.Dispose(); $bitmap.Dispose(); $highGraphics.Dispose(); $highResolution.Dispose(); $tileBrush.Dispose(); $tilePath.Dispose()
    return ,$bytes
}

function New-IcoBytes($Frames) {
    $ordered = @($Frames | Sort-Object Size)
    $offset = 6 + 16 * $ordered.Count
    $memory = [IO.MemoryStream]::new()
    $writer = [IO.BinaryWriter]::new($memory)
    $writer.Write([UInt16]0); $writer.Write([UInt16]1); $writer.Write([UInt16]$ordered.Count)
    foreach ($frame in $ordered) {
        $dimension = if ($frame.Size -eq 256) { 0 } else { $frame.Size }
        $writer.Write([byte]$dimension); $writer.Write([byte]$dimension); $writer.Write([byte]0); $writer.Write([byte]0)
        $writer.Write([UInt16]1); $writer.Write([UInt16]32); $writer.Write([UInt32]$frame.Data.Length); $writer.Write([UInt32]$offset)
        $offset += $frame.Data.Length
    }
    foreach ($frame in $ordered) { $writer.Write([byte[]]$frame.Data) }
    $writer.Flush(); $result = $memory.ToArray(); $writer.Dispose(); $memory.Dispose()
    return ,$result
}

function Read-IcoFrames([byte[]] $Bytes) {
    if ([BitConverter]::ToUInt16($Bytes, 0) -ne 0 -or [BitConverter]::ToUInt16($Bytes, 2) -ne 1) { throw 'Input is not a valid ICO.' }
    $count = [BitConverter]::ToUInt16($Bytes, 4); $frames = New-Object 'System.Collections.Generic.List[object]'
    for ($i = 0; $i -lt $count; $i++) {
        $entry = 6 + 16 * $i; $size = [int]$Bytes[$entry]; if ($size -eq 0) { $size = 256 }
        $length = [BitConverter]::ToUInt32($Bytes, $entry + 8); $offset = [BitConverter]::ToUInt32($Bytes, $entry + 12)
        if ($offset + $length -gt $Bytes.Length) { throw "ICO frame $i exceeds the file size." }
        $data = New-Object byte[] $length; [Array]::Copy($Bytes, [int]$offset, $data, 0, [int]$length)
        if ($length -lt 8 -or [BitConverter]::ToString($data, 0, 8) -ne '89-50-4E-47-0D-0A-1A-0A') { throw "ICO frame $size is not PNG-backed." }
        $stream = [IO.MemoryStream]::new([byte[]]$data); $image = [Drawing.Image]::FromStream($stream)
        $frames.Add([pscustomobject]@{ Size=$size; Image=$image; Stream=$stream })
    }
    return $frames.ToArray()
}

function Write-AtomicBytes([string] $Path, [byte[]] $Bytes) {
    $fullPath = [IO.Path]::GetFullPath($Path)
    $parent = Split-Path -Parent $fullPath
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $temporary = $fullPath + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    [IO.File]::WriteAllBytes($temporary, $Bytes)
    Move-Item -LiteralPath $temporary -Destination $fullPath -Force
}

function Draw-ActualSize([Drawing.Graphics] $Graphics, $Frame, [int] $X, [int] $Y, [int] $CellWidth, [int] $RowHeight, [Drawing.Color] $Background) {
    $rectangle = [Drawing.Rectangle]::new($X, $Y, $CellWidth, $RowHeight)
    $brush = [Drawing.SolidBrush]::new($Background)
    $Graphics.FillRectangle($brush, $rectangle); $brush.Dispose()
    $Graphics.DrawRectangle([Drawing.Pens]::Silver, $rectangle)
    $left = $X + [int][Math]::Floor(($CellWidth - $Frame.Size) / 2)
    $top = $Y + [int][Math]::Floor(($RowHeight - $Frame.Size) / 2)
    $Graphics.DrawImage($Frame.Image, $left, $top, $Frame.Size, $Frame.Size)
}

$sourceFullPath = (Resolve-Path -LiteralPath $SourcePng).Path
$sourceBytes = [IO.File]::ReadAllBytes($sourceFullPath)
$sourceHash = (Get-FileHash -LiteralPath $sourceFullPath -Algorithm SHA256).Hash
$sourceImage = [Drawing.Bitmap]::FromFile($sourceFullPath)
if ($sourceImage.Width -ne $sourceImage.Height) { throw "Source PNG must be square; got $($sourceImage.Width)x$($sourceImage.Height)." }
$bounds = Get-SourceArtworkBounds $sourceImage
$margin = [int][Math]::Ceiling([Math]::Max($bounds.Width, $bounds.Height) * 0.06)
$cropSize = [Math]::Min($sourceImage.Width, [Math]::Max($bounds.Width, $bounds.Height) + 2 * $margin)
$centerX = ($bounds.Left + $bounds.Right) / 2.0; $centerY = ($bounds.Top + $bounds.Bottom) / 2.0
$cropLeft = [int][Math]::Floor($centerX - $cropSize / 2.0); $cropTop = [int][Math]::Floor($centerY - $cropSize / 2.0)
$cropLeft = [Math]::Max(0, [Math]::Min($sourceImage.Width - $cropSize, $cropLeft))
$cropTop = [Math]::Max(0, [Math]::Min($sourceImage.Height - $cropSize, $cropTop))
$crop = $sourceImage.Clone([Drawing.Rectangle]::new($cropLeft, $cropTop, $cropSize, $cropSize), [Drawing.Imaging.PixelFormat]::Format32bppArgb)
$cropRectangle = [Drawing.Rectangle]::new($cropLeft, $cropTop, $cropSize, $cropSize)
$sizes = @(16, 20, 24, 32, 36, 40, 48, 64, 96, 128, 256)
$frames = @($sizes | ForEach-Object { [pscustomobject]@{ Size=[int]$_; Data=(New-SquarePngBytes $crop ([int]$_)) } })
$newIcoBytes = New-IcoBytes $frames
$newWebPngBytes = New-SquarePngBytes $crop 512

if ($PreviewPath) {
    $cropPreview = [Drawing.Bitmap]::new(700, 700)
    $cropGraphics = [Drawing.Graphics]::FromImage($cropPreview)
    $cropGraphics.Clear([Drawing.Color]::White)
    $cropGraphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $cropGraphics.DrawImage($sourceImage, [Drawing.Rectangle]::new(0, 0, 700, 700))
    $cropScale = 700.0 / $sourceImage.Width
    $cropDisplay = [Drawing.Rectangle]::new([int][Math]::Round($cropLeft * $cropScale), [int][Math]::Round($cropTop * $cropScale), [int][Math]::Round($cropSize * $cropScale), [int][Math]::Round($cropSize * $cropScale))
    $cropPen = [Drawing.Pen]::new([Drawing.Color]::Magenta, 3)
    $cropGraphics.DrawRectangle($cropPen, $cropDisplay)
    $cropPreviewPath = Join-Path (Split-Path -Parent ([IO.Path]::GetFullPath($PreviewPath))) 'lite-cowork-swift-crop-outline.png'
    $cropPreview.Save($cropPreviewPath, [Drawing.Imaging.ImageFormat]::Png)
    $cropPen.Dispose(); $cropGraphics.Dispose(); $cropPreview.Dispose()

    $oldIco = [IO.File]::ReadAllBytes([IO.Path]::GetFullPath($IconPath))
    $oldFrames = Read-IcoFrames $oldIco
    $newFrames = Read-IcoFrames $newIcoBytes
    $columnWidth = 280; $sizeColumn = 62; $headerHeight = 34; $rowHeights = @($sizes | ForEach-Object { [Math]::Max(76, [int]$_ + 18) })
    $totalHeight = $headerHeight + ($rowHeights | Measure-Object -Sum).Sum
    $sheet = [Drawing.Bitmap]::new(($sizeColumn + 4 * $columnWidth), $totalHeight)
    $canvas = [Drawing.Graphics]::FromImage($sheet); $canvas.Clear([Drawing.Color]::White)
    $font = [Drawing.Font]::new('Segoe UI', 9); $bold = [Drawing.Font]::new('Segoe UI', 9, [Drawing.FontStyle]::Bold)
    $headers = @('Old / light', 'Old / dark', 'Swifts / light', 'Swifts / dark')
    for ($i = 0; $i -lt 4; $i++) { $canvas.DrawString($headers[$i], $bold, [Drawing.Brushes]::Black, $sizeColumn + $i * $columnWidth + 6, 8) }
    $light = [Drawing.Color]::FromArgb(255, 245, 244, 240); $dark = [Drawing.Color]::FromArgb(255, 25, 31, 42); $y = $headerHeight
    for ($i = 0; $i -lt $sizes.Count; $i++) {
        $size = [int]$sizes[$i]; $rowHeight = [int]$rowHeights[$i]
        $canvas.DrawString("${size}px", $font, [Drawing.Brushes]::Black, 6, $y + [Math]::Floor(($rowHeight - 18) / 2))
        $old = $oldFrames | Where-Object { $_.Size -eq $size } | Select-Object -First 1
        $new = $newFrames | Where-Object { $_.Size -eq $size } | Select-Object -First 1
        if ($old) { Draw-ActualSize $canvas $old $sizeColumn $y $columnWidth $rowHeight $light; Draw-ActualSize $canvas $old ($sizeColumn + $columnWidth) $y $columnWidth $rowHeight $dark }
        if ($new) { Draw-ActualSize $canvas $new ($sizeColumn + 2 * $columnWidth) $y $columnWidth $rowHeight $light; Draw-ActualSize $canvas $new ($sizeColumn + 3 * $columnWidth) $y $columnWidth $rowHeight $dark }
        $y += $rowHeight
    }
    $previewFullPath = [IO.Path]::GetFullPath($PreviewPath); $previewParent = Split-Path -Parent $previewFullPath
    if ($previewParent) { New-Item -ItemType Directory -Path $previewParent -Force | Out-Null }
    $sheet.Save($previewFullPath, [Drawing.Imaging.ImageFormat]::Png)
    $canvas.Dispose(); $font.Dispose(); $bold.Dispose(); $sheet.Dispose()
    foreach ($frame in $oldFrames) { $frame.Image.Dispose(); $frame.Stream.Dispose() }
    foreach ($frame in $newFrames) { $frame.Image.Dispose(); $frame.Stream.Dispose() }
    Write-Output "CROP_PREVIEW=$cropPreviewPath"
    Write-Output "PREVIEW=$previewFullPath"
}

Write-AtomicBytes $IconPath $newIcoBytes
Write-AtomicBytes $WebPngPath $newWebPngBytes
$sourceImage.Dispose(); $crop.Dispose()
$sizesString = $sizes -join ','
Write-Output "SOURCE_SHA256=$sourceHash"
Write-Output "CROP=$($cropLeft),$($cropTop),$($cropSize)x$($cropSize); PADDING=$($margin)px"
Write-Output "ICO=$([IO.Path]::GetFullPath($IconPath)); FRAMES=$sizesString"
Write-Output "WEB_PNG=$([IO.Path]::GetFullPath($WebPngPath)); SIZE=512x512"
