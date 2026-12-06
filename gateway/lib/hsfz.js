// BMW HSFZ (ENET diagnostics over TCP 6801).
// Telegram: 4-byte big-endian length (body only, header not counted) | 2-byte control | body
// Diagnostic body: src | tgt | UDS bytes
import { EventEmitter } from 'node:events';

export const CTRL = {
  DIAG: 0x0001, ACK: 0x0002, TERM15: 0x0010, IDENT: 0x0011, ALIVE: 0x0012, STATUS: 0x0013,
};
export const TESTER = 0xF4;
const MAX_ACK = 13;

export function buildTelegram(ctrl, body) {
  const out = Buffer.alloc(6 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.writeUInt16BE(ctrl, 4);
  body.copy(out, 6);
  return out;
}

// Answer to a vehicle identification request (control 0x0011), as a ZGW sends it
export function buildIdent(vin) {
  return buildTelegram(CTRL.IDENT, Buffer.from(`DIAGADR10BMWMAC000000000000BMWVIN${vin}`, 'latin1'));
}

export function buildDiag(src, tgt, uds) {
  return buildTelegram(CTRL.DIAG, Buffer.concat([Buffer.from([src, tgt]), uds]));
}

// Not confirmed against a real gateway: the request echoed with control 0x0002, cut to
// 13 bytes (EdiabasLib MaxAckLength). Check E-Sys's log if it rejects this.
export function buildAck(requestTelegram) {
  const ack = Buffer.from(requestTelegram.subarray(0, Math.min(MAX_ACK, requestTelegram.length)));
  ack.writeUInt32BE(ack.length - 6, 0);
  ack.writeUInt16BE(CTRL.ACK, 4);
  return ack;
}

export class TelegramDecoder extends EventEmitter {
  constructor() {
    super();
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 6) {
      const len = this.buf.readUInt32BE(0);
      if (len > 0x10000) {
        this.emit('error', new Error(`HSFZ length ${len} too large, dropping buffer`));
        this.buf = Buffer.alloc(0);
        return;
      }
      if (this.buf.length < 6 + len) return;
      const raw = Buffer.from(this.buf.subarray(0, 6 + len));
      this.buf = this.buf.subarray(6 + len);
      this.emit('telegram', { ctrl: raw.readUInt16BE(4), body: raw.subarray(6), raw });
    }
  }
}
