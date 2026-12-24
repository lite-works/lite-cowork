[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $DistDir
)

$ErrorActionPreference = 'Stop'
$dist = (Resolve-Path -LiteralPath $DistDir).Path
$index = Join-Path $dist 'index.html'
if (-not (Test-Path -LiteralPath $index -PathType Leaf)) { throw "Web build is missing $index" }
$html = Get-Content -LiteralPath $index -Raw
if ([string]::IsNullOrWhiteSpace($html) -or $html -notmatch '(?i)<div\s+id=["'']root["'']') {
    throw 'web/dist/index.html is empty or has no application root.'
}

$resources = [regex]::Matches($html, '(?i)<(?:script|link)\b[^>]*?\b(?:src|href)=["'']([^"'']+)["''][^>]*>')
$localResources = @()
foreach ($match in $resources) {
    $url = $match.Groups[1].Value
    if ($url -match '^(?:[a-z][a-z0-9+.-]*:|//|#)') { continue }
    $relative = [Uri]::UnescapeDataString(($url -split '[?#]', 2)[0]).TrimStart('/')
    if ([string]::IsNullOrWhiteSpace($relative) -or $relative.Split('/') -contains '..') {
        throw "Invalid local entry resource in index.html: $url"
    }
    $candidate = [IO.Path]::GetFullPath((Join-Path $dist ($relative -replace '/', [IO.Path]::DirectorySeparatorChar)))
    if (-not $candidate.StartsWith($dist.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Entry resource escapes web/dist: $url"
    }
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf) -or (Get-Item -LiteralPath $candidate).Length -le 0) {
        throw "Web build entry resource is missing or empty: $url"
    }
    $localResources += $candidate
}
if (-not ($html -match '(?i)<script\b[^>]*\bsrc=')) { throw 'web/dist/index.html has no script entry.' }
if (-not ($html -match '(?i)<link\b[^>]*\brel=["'']stylesheet["''][^>]*\bhref=')) { throw 'web/dist/index.html has no stylesheet entry.' }
Write-Output "Verified web/dist/index.html and $($localResources.Count) local entry resources."
