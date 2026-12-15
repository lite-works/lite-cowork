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
        $sizes += $width
    }
    return ,$sizes
}

if (-not (Test-Path -LiteralPath $iconPath -PathType Leaf)) { throw 'Source ICO is missing.' }
$iconSizes = Read-IconSizes ([IO.File]::ReadAllBytes($iconPath))
if ((Compare-Object $expectedSizes $iconSizes).Count -ne 0) { throw "Unexpected ICO frames: $($iconSizes -join ', ')" }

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

Write-Output 'PASS: compiled PE manifest is PerMonitorV2; host scales at 96-DPI baseline and responds to DPI changes; workspace chrome and browser shortcuts are present; 11 ICO frames are embedded and 24/36/48px selection is exact.'
