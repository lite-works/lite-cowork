[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $BrowserPath
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$browser = (Resolve-Path -LiteralPath $BrowserPath).Path
$iconPath = Join-Path $root 'installer\lile.ico'
$sourcePngPath = Join-Path $root 'installer\lite-cowork-icon-source.png'
$webPngPath = Join-Path $root 'web\public\lite-cowork-icon.png'
$sourcePath = Join-Path $root 'installer\browser\Browser.cs'
$expectedSizes = @(16, 20, 24, 32, 36, 40, 48, 64, 96, 128, 256)

function Read-IconSizes([byte[]] $Bytes) {
    $count = [BitConverter]::ToUInt16($Bytes, 4)
    $sizes = @()
    for ($i = 0; $i -lt $count; $i++) {
        $entry = 6 + 16 * $i
        $width = [int]$Bytes[$entry]; $height = [int]$Bytes[$entry + 1]
        if ($width -eq 0) { $width = 256 }; if ($height -eq 0) { $height = 256 }
        if ($width -ne $height) { throw "Non-square icon frame: $width x $height" }
        $length = [BitConverter]::ToUInt32($Bytes, $entry + 8); $offset = [BitConverter]::ToUInt32($Bytes, $entry + 12)
        if ($offset + $length -gt $Bytes.Length -or $length -lt 8) { throw "ICO frame $i is out of bounds." }
        $frameBytes = New-Object byte[] $length; [Array]::Copy($Bytes, [int]$offset, $frameBytes, 0, [int]$length)
        if ([BitConverter]::ToString($frameBytes, 0, 8) -ne '89-50-4E-47-0D-0A-1A-0A') { throw "ICO frame $($width)x$($height) is not PNG-backed." }
        $frameStream = [IO.MemoryStream]::new([byte[]]$frameBytes); $frameImage = [Drawing.Image]::FromStream($frameStream)
        if ($frameImage.Width -ne $width -or $frameImage.Height -ne $height) { throw "ICO frame directory size mismatch at $($width)x$($height)." }
        Assert-RoundedTile ([Drawing.Bitmap]$frameImage) "ICO $($width)x$($height)"
        $frameImage.Dispose(); $frameStream.Dispose()
        $sizes += $width
    }
    return ,$sizes
}

function Assert-RoundedTile([Drawing.Bitmap] $Image, [string] $Label) {
    $right = ($Image.Width - 1)
    $bottom = ($Image.Height - 1)
    foreach ($point in @(@(0, 0), @($right, 0), @(0, $bottom), @($right, $bottom))) {
        if ($Image.GetPixel($point[0], $point[1]).A -ne 0) { throw "$Label has a non-transparent rounded corner." }
    }
    $centerX = [int]($Image.Width / 2)
    $centerY = [int]($Image.Height / 2)
    $centerAlpha = $Image.GetPixel($centerX, $centerY).A
    $topEdgeAlpha = $Image.GetPixel($centerX, 0).A
    if ($centerAlpha -ne 255) { throw "$Label tile center is not opaque (alpha $centerAlpha)." }
    if ($topEdgeAlpha -lt 232) { throw "$Label top-center edge is not near-opaque (alpha $topEdgeAlpha)." }
    if ($Image.Width -ge 64) {
        $limit = [Math]::Min($Image.Width - 1, [int][Math]::Ceiling($Image.Width * 0.24))
        $hasAntialiasedEdge = $false
        for ($y = 0; $y -le $limit -and -not $hasAntialiasedEdge; $y++) {
            for ($x = 0; $x -le $limit; $x++) {
                $alpha = $Image.GetPixel($x, $y).A
                if ($alpha -gt 0 -and $alpha -lt 255) { $hasAntialiasedEdge = $true; break }
            }
        }
        if (-not $hasAntialiasedEdge) { throw "$Label rounded edge has no antialiasing." }
    }
}

if (-not (Test-Path -LiteralPath $iconPath -PathType Leaf)) { throw 'Source ICO is missing.' }
$iconSizes = Read-IconSizes ([IO.File]::ReadAllBytes($iconPath))
if ((Compare-Object $expectedSizes $iconSizes).Count -ne 0) { throw "Unexpected ICO frames: $($iconSizes -join ', ')" }
if (-not (Test-Path -LiteralPath $sourcePngPath -PathType Leaf)) { throw 'Canonical two-swift PNG source is missing.' }
$sourceHash = (Get-FileHash -LiteralPath $sourcePngPath -Algorithm SHA256).Hash
if ($sourceHash -ne '9C419B9F21649CE25A1A9739F3E3F1CF911BED336ECAB93327E84ACD51A0B7C1') { throw "Canonical source PNG changed: $sourceHash" }
if (-not (Test-Path -LiteralPath $webPngPath -PathType Leaf)) { throw 'Generated web/PWA icon is missing.' }
$webImage = [Drawing.Image]::FromFile($webPngPath)
if ($webImage.Width -ne 512 -or $webImage.Height -ne 512) { throw "Generated web icon must be 512x512, got $($webImage.Width)x$($webImage.Height)." }
Assert-RoundedTile ([Drawing.Bitmap]$webImage) '512px web icon'
$webImage.Dispose()
if (Test-Path -LiteralPath (Join-Path $root 'web\public\favicon.svg')) { throw 'The old cat favicon.svg remains in shipped assets.' }
$index = Get-Content -LiteralPath (Join-Path $root 'web\index.html') -Raw
$vite = Get-Content -LiteralPath (Join-Path $root 'web\vite.config.ts') -Raw
$app = Get-Content -LiteralPath (Join-Path $root 'web\src\App.tsx') -Raw
$setup = Get-Content -LiteralPath (Join-Path $root 'installer\lile.iss') -Raw
$launcherBuild = Get-Content -LiteralPath (Join-Path $root 'installer\build.ps1') -Raw
$browserBuild = Get-Content -LiteralPath (Join-Path $root 'installer\browser\build.ps1') -Raw
if ($index -notmatch '<link rel="icon" type="image/png" href="/lite-cowork-icon\.png"') { throw 'HTML favicon is not wired to the swift PNG.' }
if ($vite -notmatch "includeAssets: \['lite-cowork-icon\.png'\]" -or $vite -notmatch "src: '/lite-cowork-icon\.png'.*type: 'image/png'") { throw 'PWA manifest does not include the swift PNG icon.' }
if ([regex]::Matches($app, '/lite-cowork-icon\.png').Count -ne 4) { throw 'Workspace brand marks do not all use the swift PNG.' }
if ($setup -notmatch 'SetupIconFile=\{#RepoRoot\}\\installer\\lile\.ico' -or $launcherBuild -notmatch '-ico \(Join-Path \$PSScriptRoot ''lile\.ico''\)') { throw 'Inno Setup or launcher build is not wired to the generated swift ICO.' }
if ($browserBuild -notmatch '"/win32icon:\$icon"' -or $browserBuild -notmatch '"/resource:\$icon,LileBrowser\.lile\.ico"') { throw 'WebView2 host window/taskbar icon is not wired to the generated swift ICO.' }

$source = Get-Content -LiteralPath $sourcePath -Raw
foreach ($required in @('AutoScaleMode = AutoScaleMode.Dpi', 'AutoScaleDimensions = new System.Drawing.SizeF(96f, 96f)', 'GetDpiForWindow', 'WmDpiChanged', 'ProcessCmdKey', 'UpdateWorkspaceChrome', 'toolbar.Visible = showBrowserChrome', 'status.Visible = showBrowserChrome', 'View = new WebView2 { Dock = DockStyle.Fill', 'AreDevToolsEnabled = false', 'e.State = CoreWebView2PermissionState.Deny')) {
    if ($source.IndexOf($required, [StringComparison]::Ordinal) -lt 0) { throw "Host source is missing expected DPI or chrome behavior: $required" }
}
$defaultDeclaration = 'DefaultBrowserAddress = "https://lite-works.github.io/"'
if ($source.IndexOf($defaultDeclaration, [StringComparison]::Ordinal) -lt 0) { throw 'The new-tab default URL is not set to the Lite Works site.' }
$defaultUses = [regex]::Matches($source, 'OpenExternalTab\(DefaultBrowserAddress').Count
if ($defaultUses -ne 3) { throw "Expected three explicit new-tab default call sites, got $defaultUses." }
if ($source -match 'OpenExternalTab\("https://www\.example\.com/') { throw 'The old example.com default is still present.' }
if ($source -notmatch 'appAddress = isApp \? initialAddress : ""') { throw 'The local workspace initial landing path changed.' }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BrowserPeResources
{
    [DllImport("kernel32.dll", EntryPoint="LoadLibraryExW", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern IntPtr LoadLibraryEx(string name, IntPtr file, uint flags);
    [DllImport("kernel32.dll", EntryPoint="FindResourceW", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern IntPtr FindResource(IntPtr module, IntPtr name, IntPtr type);
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern uint SizeofResource(IntPtr module, IntPtr resource);
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern IntPtr LoadResource(IntPtr module, IntPtr resource);
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern IntPtr LockResource(IntPtr data);
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool FreeLibrary(IntPtr module);
}
'@

$module = [BrowserPeResources]::LoadLibraryEx($browser, [IntPtr]::Zero, 0x22)
if ($module -eq [IntPtr]::Zero) { throw "Could not inspect compiled PE: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
try {
    $manifest = [BrowserPeResources]::FindResource($module, [IntPtr]1, [IntPtr]24)
    if ($manifest -eq [IntPtr]::Zero) { throw 'Compiled PE does not contain RT_MANIFEST resource #1.' }
    $length = [BrowserPeResources]::SizeofResource($module, $manifest)
    $data = [BrowserPeResources]::LoadResource($module, $manifest)
    $pointer = [BrowserPeResources]::LockResource($data)
    if ($length -eq 0 -or $pointer -eq [IntPtr]::Zero) { throw 'Compiled PE manifest could not be read.' }
    $manifestBytes = New-Object byte[] $length
    [Runtime.InteropServices.Marshal]::Copy($pointer, $manifestBytes, 0, [int]$length)
    $manifestText = [Text.Encoding]::UTF8.GetString($manifestBytes)
    if ($manifestText -notmatch 'PerMonitorV2' -or $manifestText -notmatch 'PerMonitor' -or $manifestText -notmatch 'true/pm') {
        throw 'Compiled PE manifest is missing modern PerMonitorV2 and compatibility DPI declarations.'
    }
}
finally { [void][BrowserPeResources]::FreeLibrary($module) }

$assembly = [Reflection.Assembly]::LoadFile($browser)
$resource = $assembly.GetManifestResourceStream('LileBrowser.lile.ico')
if ($null -eq $resource) { throw 'Compiled host does not embed the complete DPI-selectable ICO.' }
try {
    $resourceBytes = New-Object byte[] $resource.Length
    [void]$resource.Read($resourceBytes, 0, $resourceBytes.Length)
    $embeddedSizes = Read-IconSizes $resourceBytes
    if ((Compare-Object $expectedSizes $embeddedSizes).Count -ne 0) { throw "Embedded icon frames differ: $($embeddedSizes -join ', ')" }
    foreach ($size in @(24, 36, 48)) {
        $resource.Position = 0
        $selectedIcon = [Drawing.Icon]::new($resource, [Drawing.Size]::new($size, $size))
        if ($selectedIcon.Size.Width -ne $size -or $selectedIcon.Size.Height -ne $size) { throw "Embedded ICO did not select an exact ${size}px frame." }
        $selectedIcon.Dispose()
    }
}
finally { $resource.Dispose() }

Write-Output 'PASS: source PNG hash, 512px web/PWA icon, workspace references, launcher/Setup/browser ICO wiring and old-favicon removal; compiled PE manifest, DPI path, security checks and all 11 decoded ICO frames including 24/36/48px selection.'
