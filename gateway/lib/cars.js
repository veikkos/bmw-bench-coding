// What differs per car: CAN bitrate, the frames that keep the cluster awake, where the
// cluster answers on CAN, and whether the gateway reads the VIN at start-up.
// Pick one with `--car` in gateway.js and uds.js. A car may have codingKeepAwake frames that
// replace keepAwake with `--coding`, for clusters that take coding writes only in some state.

// Keep-awake frame: CAN id, period, data (its length is the DLC), optional CRC-8 into byte 0
// (poly 1D, init FF, xor crcXor) and optional counter in byte ctrByte:
//   'nibble' = low nibble counts 0..14, 'byte' = whole byte counts up.
export const CARS = {
  f02: {
    name: 'F02',
    bitrate: 500,
    // E-Sys asks for the cluster at 0x60, the cluster answers at 0x86
    addrMap: { 0x60: 0x86 },
    readVin: true,
    keepAwake: [
      // Terminal status KL15 (canSendIgnitionFrame)
      { id: 0x12F, periodMs: 100, data: [0x00, 0x80, 0x8A, 0xDD, 0xF1, 0x01, 0x30, 0x06], crcXor: 0x44, ctrByte: 1, ctr: 'nibble' },
      // Gateway network management (canSendNetworkManagement)
      { id: 0x510, periodMs: 500, data: [0x00, 0x00, 0x00, 0x00, 0xFF, 0xFF, 0x00, 0x10] },
      // Parked car: without these the cluster refuses the coding session (10 41 -> 7F 10 22).
      // Speed 0, stationary (canSendSpeed)
      { id: 0x1A1, periodMs: 100, data: [0x00, 0xC0, 0x00, 0x00, 0x81], crcXor: 0xA9, ctrByte: 1, ctr: 'nibble' },
      // Gear P (canSendGearboxData)
      { id: 0x3FD, periodMs: 100, data: [0x00, 0x00, 0x20, 0xFC, 0xFF], crcXor: 0xD6, ctrByte: 1, ctr: 'nibble' },
      // Engine speed 0 (canSendRPM)
      { id: 0x0F3, periodMs: 100, data: [0x00, 0x00, 0x00, 0xC0, 0xF0, 0xFF, 0xFF, 0xFF], crcXor: 0x7A, ctrByte: 1, ctr: 'nibble' },
      // Vehicle state (canSendVehicleState)
      { id: 0x3A0, periodMs: 200, data: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00] },
      // Gateway alive
      { id: 0x0C0, periodMs: 200, data: [0xF0, 0xFF], ctrByte: 0, ctr: 'nibble' },
    ],
  },
  f40: {
    name: 'F40',
    bitrate: 500,
    addrMap: { 0x60: 0x60 },
    readVin: true,
    // From f40-can-cluster. Once asleep the cluster wakes only from a 12 V restart, so these have
    // to be running before the 12 V comes on.
    keepAwake: [
      // Terminal status KL15 (canSendIgnitionFrame)
      { id: 0x12F, periodMs: 100, data: [0x00, 0x80, 0x8A, 0xDD, 0xF1, 0x01, 0x30, 0x06], crcXor: 0x44, ctrByte: 1, ctr: 'nibble' },
      // Gateway network management. With the F02 payload the F40 sleeps after about 6 s.
      { id: 0x510, periodMs: 100, data: [0x40, 0x10, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF] },
      // Vehicle status, terminal R on (canSendVehicleStatus)
      { id: 0x03C, periodMs: 100, data: [0x00, 0xA0, 0x02, 0x12, 0x01, 0x00, 0x2A, 0xFF], crcXor: 0x91, ctrByte: 1, ctr: 'nibble' },
      // Parked car: speed 0, gear P, engine speed 0
      { id: 0x1A1, periodMs: 100, data: [0x00, 0xC0, 0x00, 0x00, 0x81], crcXor: 0xA9, ctrByte: 1, ctr: 'nibble' },
      { id: 0x3FD, periodMs: 100, data: [0x00, 0x00, 0x20, 0xFC, 0xFF], crcXor: 0xD6, ctrByte: 1, ctr: 'nibble' },
      { id: 0x0F3, periodMs: 100, data: [0x00, 0x00, 0x00, 0xC0, 0xF0, 0x44, 0xFF, 0xFF], crcXor: 0x7A, ctrByte: 1, ctr: 'nibble' },
      // Vehicle state
      { id: 0x3A0, periodMs: 200, data: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00] },
      // Gateway alive
      { id: 0x0C0, periodMs: 100, data: [0xF0, 0xFF], ctrByte: 0, ctr: 'nibble' },
    ],
  },
  e90: {
    name: 'E90',
    bitrate: 100,  // K-CAN
    addrMap: { 0x60: 0x60 },
    readVin: false,
    keepAwake: [
      // Terminal status, ignition on (e90-can-cluster canSendIgnitionFrame, byte 0 0x55)
      { id: 0x130, periodMs: 100, data: [0x55, 0x42, 0x69, 0x8F, 0xE2, 0x00, 0x00, 0x00], ctrByte: 4, ctr: 'byte' },
    ],
    // With --coding. The cluster refuses coding writes (7F 2E 40) unless the terminal status
    // says engine running (byte 0 0x45), which lights warning lamps since nothing else is there.
    codingKeepAwake: [
      { id: 0x130, periodMs: 100, data: [0x45, 0x42, 0x69, 0x8F, 0xE2, 0x00, 0x00, 0x00], ctrByte: 4, ctr: 'byte' },
    ],
  },
};

// coding: use the car's codingKeepAwake frames, if it has any
export function carProfile(name, { coding = false } = {}) {
  const car = CARS[name?.toLowerCase()];
  if (!car) throw new Error(`unknown car "${name}", known: ${Object.keys(CARS).join(', ')}`);
  if (coding && car.codingKeepAwake) return { ...car, keepAwake: car.codingKeepAwake, coding: true };
  return { ...car, coding: false };
}

const BITRATE_CODE = { 100: 1, 500: 5 };
const CTR_FLAG = { nibble: 0x02, byte: 0x04 };
const FRAME_BYTES = 16;
const MAX_FRAMES = 8;

// Payload of the bridge's CONFIG frame (bridge/bridge/bridge.ino)
export function encodeConfig(car) {
  if (!BITRATE_CODE[car.bitrate]) throw new Error(`bridge has no ${car.bitrate} kbit/s`);
  if (car.keepAwake.length > MAX_FRAMES) throw new Error(`at most ${MAX_FRAMES} keep-awake frames`);
  const out = Buffer.alloc(1 + car.keepAwake.length * FRAME_BYTES);
  out[0] = BITRATE_CODE[car.bitrate];
  car.keepAwake.forEach((f, i) => {
    if (f.data.length < 1 || f.data.length > 8) throw new Error(`frame ${f.id.toString(16)}: 1-8 data bytes`);
    const r = out.subarray(1 + i * FRAME_BYTES);
    r.writeUInt16BE(f.id, 0);
    r.writeUInt16BE(f.periodMs, 2);
    r[4] = f.data.length;
    r[5] = (f.crcXor !== undefined ? 0x01 : 0) | (f.ctr ? CTR_FLAG[f.ctr] : 0);
    r[6] = f.crcXor ?? 0;
    r[7] = f.ctrByte ?? 0;
    Buffer.from(f.data).copy(r, 8);
  });
  return out;
}
