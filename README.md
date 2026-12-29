# bmw-bench-coding

Coding a BMW cluster on the bench without a car: F-series with E-Sys, E-series with NCS Expert through EDIABAS (ENET).

- `gateway/`: HSFZ gateway stand-in that E-Sys or EDIABAS connects to, plus `uds.js` for single requests. `--car f02|f40|e90` picks the car, `--coding` lets the E90 cluster take coding writes
- `bridge/`: sketch that carries the diagnostics to CAN (Pro Micro + MCP2515, or Teensy 4.1)
- `fa/`: example vehicle orders (FA) for E-Sys and NCS Expert

For education and lawful use on hardware you own, at your own risk.
