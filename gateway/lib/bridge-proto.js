// Serial link between the PC and the bridge sketch.
// Frame: A5 | lenHi lenLo | type | payload (len bytes) | xor of lenHi..payload
import { EventEmitter } from 'node:events';

export const SYNC = 0xA5;
export const TYPE = { HELLO: 0x01, REQ: 0x02, RESP: 0x03, ERR: 0x04, LOG: 0x05, CONFIG: 0x06 };
export const ERR_NAMES = {
  1: 'FC_TIMEOUT', 2: 'CF_TIMEOUT', 3: 'TOO_LONG', 4: 'BAD_SEQ',
  5: 'BUSY', 6: 'TX_FAIL', 7: 'FC_ABORT', 8: 'NOT_CONFIGURED',
};
export const CONFIG_STATUS = { 0: 'OK', 1: 'BAD_LENGTH', 2: 'BAD_BITRATE', 3: 'CAN_INIT', 4: 'BUSY' };
export const MAX_PAYLOAD = 520;

export function encodeFrame(type, payload) {
  const out = Buffer.alloc(payload.length + 5);
  out[0] = SYNC;
  out.writeUInt16BE(payload.length, 1);
  out[3] = type;
  payload.copy(out, 4);
  let x = 0;
  for (let i = 1; i < out.length - 1; i++) x ^= out[i];
  out[out.length - 1] = x;
  return out;
}

export class FrameDecoder extends EventEmitter {
  constructor() {
    super();
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const start = this.buf.indexOf(SYNC);
      if (start < 0) {
        if (this.buf.length) this.emit('garbage', this.buf);
        this.buf = Buffer.alloc(0);
        return;
      }
      if (start > 0) {
        this.emit('garbage', this.buf.subarray(0, start));
        this.buf = this.buf.subarray(start);
      }
      if (this.buf.length < 4) return;
      const len = this.buf.readUInt16BE(1);
      if (len > MAX_PAYLOAD) {
        this.emit('garbage', this.buf.subarray(0, 1));
        this.buf = this.buf.subarray(1);
        continue;
      }
      if (this.buf.length < len + 5) return;
      let x = 0;
      for (let i = 1; i < len + 4; i++) x ^= this.buf[i];
      if (x !== this.buf[len + 4]) {
        this.emit('garbage', this.buf.subarray(0, 1));
        this.buf = this.buf.subarray(1);
        continue;
      }
      const type = this.buf[3];
      const payload = Buffer.from(this.buf.subarray(4, 4 + len));
      this.buf = this.buf.subarray(len + 5);
      this.emit('frame', { type, payload });
    }
  }
}
