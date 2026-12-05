param(
    [switch]$Upload,
    [string]$Port = "COM9"
)

# Builds the diagnostic bridge for the Pro Micro + MCP2515, with -Upload flashes it too.
# To go back, flash the sketch the board normally runs.

$ErrorActionPreference = "Stop"
$Fqbn = "arduino:avr:leonardo"
$sketch = Join-Path $PSScriptRoot "bridge"
$out = Join-Path $PSScriptRoot "build"

$cli = (Get-Command arduino-cli -ErrorAction SilentlyContinue).Source
if (-not $cli) { $cli = "$env:LOCALAPPDATA\Programs\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe" }
if (-not (Test-Path $cli)) { throw "arduino-cli not found" }

& $cli compile --fqbn $Fqbn --build-path $out $sketch
if ($LASTEXITCODE -ne 0) { throw "compile failed" }
if (-not $Upload) { exit 0 }

# A running sketch with USB serial jumps to the bootloader by itself (1200 baud touch)
$ErrorActionPreference = "Continue"
& $cli upload -p $Port --fqbn $Fqbn --input-dir $out $sketch 2>&1 | Out-String | Write-Output
if ($LASTEXITCODE -eq 0) { Write-Output "Flashed."; exit 0 }

# Otherwise short RST to GND: the bootloader shows up as a new port for 8 seconds
$hex = Join-Path $out "bridge.ino.hex"
$ad = Get-ChildItem "$env:LOCALAPPDATA\Arduino15\packages\arduino\tools\avrdude" -Directory | Select-Object -Last 1
$before = [System.IO.Ports.SerialPort]::GetPortNames()
Write-Output "Short RST to GND now (twice if needed)..."
$end = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $end) {
    $now = [System.IO.Ports.SerialPort]::GetPortNames()
    $new = @($now | Where-Object { $before -notcontains $_ })
    if ($new.Count) {
        Start-Sleep -Milliseconds 300
        & (Join-Path $ad.FullName "bin\avrdude.exe") -C (Join-Path $ad.FullName "etc\avrdude.conf") `
            -p atmega32u4 -c avr109 -P $new[0] -b 57600 -D "-Uflash:w:${hex}:i"
        if ($LASTEXITCODE -eq 0) { Write-Output "Flashed."; exit 0 }
        throw "upload failed"
    }
    $before = $now
    Start-Sleep -Milliseconds 50
}
throw "no bootloader port appeared"
