# Draws the app icon from src/themes/keerow-ghost.txt, then generates every icon size.
# Solid pixels (not dots): at taskbar size (~32px) the white gaps between dots wash the colours out.
#
#   powershell -ExecutionPolicy Bypass -File scripts\make-icon.ps1 [-Purple '#740096'] [-Black '#000000']
#
# Works from any folder. The dev session only picks up a new icon after a rebuild, so this
# touches tauri.conf.json to trigger one.
param(
  [string]$Purple = '#8B3290',
  [string]$Black = '#000000'
)
$ErrorActionPreference = 'Stop'
# Paths below are relative to the project root, so work from there wherever this was started.
Push-Location (Split-Path -Parent $PSScriptRoot)
trap { Pop-Location; break }
Add-Type -AssemblyName System.Drawing

# Decode the half-block art into a pixel grid, then take every 2nd dot: the art is a 2x upscale of a 24x24 drawing.
$art = [IO.File]::ReadAllText((Resolve-Path src\themes\keerow-ghost.txt), [Text.Encoding]::UTF8).TrimEnd("`n").Split("`n")
$FULL = [char]0x2588; $UP = [char]0x2580; $LO = [char]0x2584
$rows = @()
foreach ($l in $art) {
  $t = ''; $b = ''
  foreach ($c in $l.ToCharArray()) {
    $t += if ($c -eq $FULL -or $c -eq $UP) { '1' } else { '0' }
    $b += if ($c -eq $FULL -or $c -eq $LO) { '1' } else { '0' }
  }
  $rows += $t; $rows += $b
}
$W = ($rows | ForEach-Object Length | Measure-Object -Maximum).Maximum
$rows = $rows | ForEach-Object { $_.PadRight($W, '0') }
$grid = @()
for ($y = 0; $y -lt $rows.Count; $y += 2) {
  $line = ''; for ($x = 0; $x -lt $W; $x += 2) { $line += $rows[$y][$x] }; $grid += $line
}

# Bounding box, so the ghost is centred.
$minX = 99; $maxX = -1; $minY = 99; $maxY = -1
for ($y = 0; $y -lt $grid.Count; $y++) {
  for ($x = 0; $x -lt $grid[$y].Length; $x++) {
    if ($grid[$y][$x] -eq '1') {
      $minX = [Math]::Min($minX, $x); $maxX = [Math]::Max($maxX, $x)
      $minY = [Math]::Min($minY, $y); $maxY = [Math]::Max($maxY, $y)
    }
  }
}
$cols = $maxX - $minX + 1; $nrows = $maxY - $minY + 1

# 1 = body, 2 = empty, 3 = outside. Flood-fill from a 1-cell border: empty cells it can't reach
# are enclosed (the shades and smirk) and get drawn black. The gaps between the tails stay white.
$m = New-Object 'int[,]' ($nrows + 2), ($cols + 2)
for ($y = 0; $y -lt $nrows; $y++) {
  for ($x = 0; $x -lt $cols; $x++) { $m[($y + 1), ($x + 1)] = if ($grid[$y + $minY][$x + $minX] -eq '1') { 1 } else { 2 } }
}
$q = New-Object System.Collections.Generic.Queue[int[]]; $q.Enqueue(@(0, 0))
while ($q.Count) {
  $p = $q.Dequeue(); $y = $p[0]; $x = $p[1]
  if ($y -lt 0 -or $x -lt 0 -or $y -gt $nrows + 1 -or $x -gt $cols + 1) { continue }
  if ($m[$y, $x] -eq 1 -or $m[$y, $x] -eq 3) { continue }
  $m[$y, $x] = 3
  $q.Enqueue(@(($y + 1), $x)); $q.Enqueue(@(($y - 1), $x)); $q.Enqueue(@($y, ($x + 1))); $q.Enqueue(@($y, ($x - 1)))
}

# White rounded square, ghost at ~72% of the icon.
$S = 1024
$bmp = New-Object Drawing.Bitmap $S, $S
$g = [Drawing.Graphics]::FromImage($bmp); $g.SmoothingMode = 'AntiAlias'; $g.Clear([Drawing.Color]::Transparent)
$r = 184; $path = New-Object Drawing.Drawing2D.GraphicsPath
$path.AddArc(0, 0, 2 * $r, 2 * $r, 180, 90); $path.AddArc($S - 2 * $r, 0, 2 * $r, 2 * $r, 270, 90)
$path.AddArc($S - 2 * $r, $S - 2 * $r, 2 * $r, 2 * $r, 0, 90); $path.AddArc(0, $S - 2 * $r, 2 * $r, 2 * $r, 90, 90); $path.CloseFigure()
$g.FillPath([Drawing.Brushes]::White, $path)
$g.SmoothingMode = 'None'
$cell = [Math]::Floor(($S * 0.72) / [Math]::Max($cols, $nrows))
$ox = [int](($S - $cols * $cell) / 2); $oy = [int](($S - $nrows * $cell) / 2)
$bodyBrush = New-Object Drawing.SolidBrush ([Drawing.ColorTranslator]::FromHtml($Purple))
$holeBrush = New-Object Drawing.SolidBrush ([Drawing.ColorTranslator]::FromHtml($Black))
for ($y = 0; $y -lt $nrows; $y++) {
  for ($x = 0; $x -lt $cols; $x++) {
    $v = $m[($y + 1), ($x + 1)]
    $brush = if ($v -eq 1) { $bodyBrush } elseif ($v -eq 2) { $holeBrush } else { $null }
    if ($brush) { $g.FillRectangle($brush, $ox + $x * $cell, $oy + $y * $cell, $cell, $cell) }
  }
}
$out = Join-Path (Resolve-Path src-tauri\icons) 'app-icon.png'
$bmp.Save($out, [Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose()
Write-Host "Drew $out ($Purple body, $Black shades and mouth)"

# Every size Tauri needs. It also writes Android/iOS icons, which this Windows app doesn't use.
# cmd /c keeps the tool's progress lines (written to stderr) from tripping $ErrorActionPreference = 'Stop'.
cmd /c "npx --no-install tauri icon src-tauri/icons/app-icon.png >nul 2>&1"
if ($LASTEXITCODE -ne 0) { throw "tauri icon failed with exit code $LASTEXITCODE" }
Remove-Item -Recurse src-tauri\icons\android, src-tauri\icons\ios -ErrorAction SilentlyContinue
(Get-Item src-tauri\tauri.conf.json).LastWriteTime = Get-Date
Write-Host 'Icon set generated; tauri.conf.json touched so the next build embeds it.'
Pop-Location
