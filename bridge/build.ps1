param(
    [ValidateSet("promicro", "teensy41")]
    [string]$Board = "promicro",
    [ValidateSet("", "mcp2515", "flexcan", "serialcan")]
    [string]$Can = "",
    [switch]$Upload,
    [string]$Port = "COM9"
)

# Builds the diagnostic bridge, with -Upload flashes it too.
#   promicro: Pro Micro + MCP2515 (F02 bench), port is its COM port
#   teensy41: Teensy 4.1 (E90 bench), the Teensy is found by itself
# -Can picks the CAN hardware: promicro has mcp2515; teensy41 has serialcan (Longan Serial CAN
# module on Serial1, the default) or flexcan (built-in controller on CAN1 with a transceiver).
# To go back, flash the sketch the board normally runs.

$ErrorActionPreference = "Stop"
$Fqbn = @{ promicro = "arduino:avr:leonardo"; teensy41 = "teensy:avr:teensy41" }[$Board]
if (-not $Can) { $Can = @{ promicro = "mcp2515"; teensy41 = "serialcan" }[$Board] }
$sketch = Join-Path $PSScriptRoot "bridge"
$out = Join-Path $PSScriptRoot "build\$Board-$Can"
Set-Content -Path (Join-Path $sketch "can_backend.h") -Encoding ascii -Value @(
    "// Written by build.ps1, not committed",
    "#define CAN_BACKEND_$($Can.ToUpper())"
)

$cli = (Get-Command arduino-cli -ErrorAction SilentlyContinue).Source
if (-not $cli) { $cli = "$env:LOCALAPPDATA\Programs\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe" }
if (-not (Test-Path $cli)) { throw "arduino-cli not found" }

& $cli compile --fqbn $Fqbn --build-path $out $sketch
if ($LASTEXITCODE -ne 0) { throw "compile failed" }
if (-not $Upload) { exit 0 }

if ($Board -eq "teensy41") {
    # The Teensy loader takes the board's own "usb:..." address, not its COM port
    $teensy = (& $cli board list --format json | ConvertFrom-Json).detected_ports |
        Where-Object { $_.port.protocol -eq "teensy" } | Select-Object -First 1
    if (-not $teensy) { throw "no Teensy found (press its program button if it does not show up)" }
    # The loader prints progress on stderr, which must not count as an error
    $ErrorActionPreference = "Continue"
    $log = & $cli upload -p $teensy.port.address --fqbn $Fqbn --input-dir $out $sketch 2>&1 | Out-String
    Write-Output $log
    if ($LASTEXITCODE -ne 0) { throw "upload failed" }
    # The loader exits 0 even when it could not reboot the Teensy (port held by another program)
    if ($log -match "did not respond") { throw "Teensy not flashed: close what holds its COM port, or press its program button" }
    Write-Output "Flashed."
    exit 0
}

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
