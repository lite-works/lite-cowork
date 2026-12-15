[CmdletBinding()]
param(
    [string] $IconPath = (Join-Path $PSScriptRoot 'lile.ico'),
    [string] $PreviewPath
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

function Read-IconFrames([byte[]] $Bytes) {
    if ($Bytes.Length -lt 6 -or [BitConverter]::ToUInt16($Bytes, 0) -ne 0 -or [BitConverter]::ToUInt16($Bytes, 2) -ne 1) { throw 'Input is not a valid ICO file.' }
    $count = [BitConverter]::ToUInt16($Bytes, 4)
    if ($count -lt 1 -or $Bytes.Length -lt (6 + 16 * $count)) { throw 'ICO directory is truncated.' }
    $frames = New-Object 'System.Collections.Generic.List[object]'
    for ($i = 0; $i -lt $count; $i++) {
        $entry = 6 + 16 * $i
        $width = [int]$Bytes[$entry]; $height = [int]$Bytes[$entry + 1]
        if ($width -eq 0) { $width = 256 }; if ($height -eq 0) { $height = 256 }
        $length = [BitConverter]::ToUInt32($Bytes, $entry + 8); $offset = [BitConverter]::ToUInt32($Bytes, $entry + 12)
        if ($offset + $length -gt $Bytes.Length) { throw "ICO frame $i is out of bounds." }
        $data = New-Object byte[] $length; [Array]::Copy($Bytes, [int]$offset, $data, 0, [int]$length)
        if ($length -lt 8 -or [BitConverter]::ToString($data, 0, 8) -ne '89-50-4E-47-0D-0A-1A-0A') { throw "ICO frame $($width)x$($height) is not PNG." }
        $stream = [IO.MemoryStream]::new([byte[]]$data); $image = [Drawing.Image]::FromStream($stream)
        if ($image.Width -ne $width -or $image.Height -ne $height) { $image.Dispose(); $stream.Dispose(); throw "ICO directory size mismatch at $($width)x$($height)." }
        $frames.Add([pscustomobject]@{ Width=$width; Height=$height; Colors=$Bytes[$entry+2]; Planes=[BitConverter]::ToUInt16($Bytes,$entry+4); BitCount=[BitConverter]::ToUInt16($Bytes,$entry+6); Data=$data; Image=$image; Stream=$stream })
    }
    return $frames.ToArray()
}

function New-IconBytes($Frames) {
    $ordered = @($Frames | Sort-Object Width, Height); $payloadOffset = 6 + 16 * $ordered.Count
    $memory = [IO.MemoryStream]::new(); $writer = [IO.BinaryWriter]::new($memory)
    $writer.Write([UInt16]0); $writer.Write([UInt16]1); $writer.Write([UInt16]$ordered.Count)
    foreach ($frame in $ordered) {
        $w = if ($frame.Width -eq 256) { 0 } else { $frame.Width }; $h = if ($frame.Height -eq 256) { 0 } else { $frame.Height }
        $writer.Write([byte]$w); $writer.Write([byte]$h); $writer.Write([byte]$frame.Colors); $writer.Write([byte]0)
        $writer.Write([UInt16]$frame.Planes); $writer.Write([UInt16]$frame.BitCount)
        $writer.Write([UInt32]$frame.Data.Length); $writer.Write([UInt32]$payloadOffset); $payloadOffset += $frame.Data.Length
    }
    foreach ($frame in $ordered) { $writer.Write([byte[]]$frame.Data) }
    $writer.Flush(); $result = $memory.ToArray(); $writer.Dispose(); $memory.Dispose()
    return ,$result
}

function Draw-PreviewFrame([Drawing.Graphics] $Graphics, $Frame, [int] $X, [int] $Y) {
    $box = 72; $maxDimension = [Math]::Max($Frame.Width, $Frame.Height)
    if ($maxDimension -le 36) { $scale = [Math]::Max(1, [Math]::Min(4, [Math]::Floor($box / $maxDimension))); $Graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::NearestNeighbor; $Graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::Half }
    else { $scale = $box / [double]$maxDimension; $Graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; $Graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality }
    $w = [int][Math]::Round($Frame.Width * $scale); $h = [int][Math]::Round($Frame.Height * $scale)
    $Graphics.DrawImage($Frame.Image, $X + [int][Math]::Floor((188-$w)/2), $Y + [int][Math]::Floor((84-$h)/2), $w, $h)
}

$iconFullPath = [IO.Path]::GetFullPath($IconPath)
$beforeBytes = [IO.File]::ReadAllBytes($iconFullPath); $before = Read-IconFrames $beforeBytes
$workingFrames = @($before)
if (@($before | Where-Object { $_.Width -eq 36 -and $_.Height -eq 36 }).Count -eq 0) {
    $sourceFrame = $before | Sort-Object @{ Expression = { $_.Width * $_.Height }; Descending = $true } | Select-Object -First 1
    $bitmap = [Drawing.Bitmap]::new(36, 36, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [Drawing.Graphics]::FromImage($bitmap); $graphics.Clear([Drawing.Color]::Transparent)
    $graphics.CompositingMode = [Drawing.Drawing2D.CompositingMode]::SourceCopy
    $graphics.CompositingQuality = [Drawing.Drawing2D.CompositingQuality]::HighQuality
    $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::Half
    $graphics.DrawImage($sourceFrame.Image, [Drawing.Rectangle]::new(0,0,36,36), 0,0,$sourceFrame.Width,$sourceFrame.Height,[Drawing.GraphicsUnit]::Pixel)
    $pngStream = [IO.MemoryStream]::new(); $bitmap.Save($pngStream,[Drawing.Imaging.ImageFormat]::Png); $newData = $pngStream.ToArray()
    $newStream = [IO.MemoryStream]::new([byte[]]$newData); $newImage = [Drawing.Image]::FromStream($newStream)
    $workingFrames += [pscustomobject]@{ Width=36; Height=36; Colors=0; Planes=1; BitCount=32; Data=$newData; Image=$newImage; Stream=$newStream }
    $graphics.Dispose(); $bitmap.Dispose(); $pngStream.Dispose()
}
$afterBytes = New-IconBytes $workingFrames
$tempIcon = $iconFullPath + '.tmp'; [IO.File]::WriteAllBytes($tempIcon,$afterBytes); Move-Item -LiteralPath $tempIcon -Destination $iconFullPath -Force

if ($PreviewPath) {
    $after = Read-IconFrames $afterBytes
    $sizes = @($before | ForEach-Object { $_.Width }; $after | ForEach-Object { $_.Width }) | Sort-Object -Unique
    $labelWidth=72; $cellWidth=188; $headerHeight=34; $rowHeight=94
    $sheet=[Drawing.Bitmap]::new(($labelWidth+2*$cellWidth),($headerHeight+$rowHeight*$sizes.Count)); $canvas=[Drawing.Graphics]::FromImage($sheet); $canvas.Clear([Drawing.Color]::White)
    $canvas.TextRenderingHint=[Drawing.Text.TextRenderingHint]::AntiAlias
    $font=[Drawing.Font]::new('Segoe UI',9); $bold=[Drawing.Font]::new('Segoe UI',9,[Drawing.FontStyle]::Bold)
    $canvas.DrawString('Size',$bold,[Drawing.Brushes]::Black,8,8); $canvas.DrawString('Before',$bold,[Drawing.Brushes]::Black,$labelWidth+8,8); $canvas.DrawString('After',$bold,[Drawing.Brushes]::Black,$labelWidth+$cellWidth+8,8)
    for($i=0;$i -lt $sizes.Count;$i++) {
        $size=[int]$sizes[$i]; $y=$headerHeight+$rowHeight*$i; $canvas.DrawString("${size}px",$font,[Drawing.Brushes]::Black,8,$y+34)
        $old=$before | Where-Object { $_.Width -eq $size -and $_.Height -eq $size } | Select-Object -First 1
        $new=$after | Where-Object { $_.Width -eq $size -and $_.Height -eq $size } | Select-Object -First 1
        if($old){ Draw-PreviewFrame $canvas $old $labelWidth $y } else { $canvas.DrawString('(missing)',$font,[Drawing.Brushes]::Gray,$labelWidth+48,$y+38) }
        if($new){ Draw-PreviewFrame $canvas $new ($labelWidth+$cellWidth) $y }
    }
    $previewFullPath=[IO.Path]::GetFullPath($PreviewPath); $parent=Split-Path -Parent $previewFullPath; if($parent){New-Item -ItemType Directory -Path $parent -Force | Out-Null}
    $sheet.Save($previewFullPath,[Drawing.Imaging.ImageFormat]::Png)
    $canvas.Dispose(); $font.Dispose(); $bold.Dispose(); $sheet.Dispose(); foreach($frame in $after){$frame.Image.Dispose();$frame.Stream.Dispose()}
    Write-Output "Preview sheet: $previewFullPath"
}
foreach($frame in $before){$frame.Image.Dispose();$frame.Stream.Dispose()}
if($workingFrames.Count -gt $before.Count){$workingFrames[-1].Image.Dispose();$workingFrames[-1].Stream.Dispose()}
Write-Output "Generated $iconFullPath with $($workingFrames.Count) frames: $((@($workingFrames | ForEach-Object { "$($_.Width)x$($_.Height)" }) -join ', '))."
