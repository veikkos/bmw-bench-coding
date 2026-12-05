# bmw-bench-coding

Coding a BMW F-series ECU on the bench with E-Sys, without a car.

- `gateway/`: HSFZ gateway stand-in that E-Sys connects to, plus `uds.js` for single UDS requests
- `bridge/`: Arduino Pro Micro + MCP2515 sketch that carries the diagnostics to CAN
- `fa/`: example vehicle order (FA) for E-Sys
