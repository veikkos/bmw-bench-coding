// Decides what happens to each diagnostic request the PC tool (E-Sys, EDIABAS) sends to the "gateway".
import { hex } from './bridge.js';

export const GATEWAY = 0x10;
export const FUNCTIONAL = 0xDF;

// Programming (flashing) is never relayed: coding only. Covers UDS (F-series) and KWP2000
// (E-series): download/transfer 34-37 are the same in both.
export function isProgramming(uds) {
  const sid = uds[0];
  if (sid === 0x10 && (uds[1] & 0x7F) === 0x02) return true;  // UDS programming session
  if (sid === 0x10 && uds[1] === 0x85) return true;            // KWP2000 programming mode
  if (sid >= 0x34 && sid <= 0x37) return true;
  if (sid === 0x31 && uds[1] === 0x01 && uds[2] === 0xFF && uds[3] === 0x00) return true;  // erase memory
  return false;
}

const neg = (sid, nrc) => Buffer.from([0x7F, sid, nrc]);

export class Router {
  constructor({ bridge, addrMap, vin, log = console.log }) {
    this.bridge = bridge;
    this.addrMap = addrMap;
    this.back = Object.fromEntries(Object.entries(addrMap).map(([k, v]) => [v, Number(k)]));
    this.vin = vin;
    this.log = log;
  }

  mapBack(canAddr) {
    return this.back[canAddr] ?? canAddr;
  }

  // Answer for the gateway's own address, or null when it has nothing to say
  gatewayAnswer(uds) {
    const sid = uds[0];
    if (sid === 0x3E) return (uds[1] & 0x80) ? null : Buffer.from([0x7E, uds[1] ?? 0]);
    if (sid === 0x22 && uds[1] === 0xF1 && uds[2] === 0x90 && this.vin) {
      return Buffer.concat([Buffer.from([0x62, 0xF1, 0x90]), Buffer.from(this.vin, 'latin1')]);
    }
    if (sid === 0x10) return Buffer.from([0x50, uds[1], 0x00, 0x32, 0x01, 0xF4]);
    const known = [0x10, 0x11, 0x14, 0x19, 0x22, 0x27, 0x2E, 0x31, 0x3E, 0x85];
    return neg(sid, known.includes(sid) ? 0x31 : 0x11);
  }

  async handle(tgt, uds) {
    const sid = uds[0];
    if (isProgramming(uds)) {
      this.log(`REFUSED programming request to ${hex([tgt])}: ${hex(uds)}`);
      return [{ src: tgt, uds: neg(sid, 0x22) }];
    }

    if (tgt === GATEWAY) {
      const a = this.gatewayAnswer(uds);
      if (a && a[0] === 0x7F) this.log(`gateway has no answer for ${hex(uds)} -> ${hex(a)}`);
      return a ? [{ src: GATEWAY, uds: a }] : [];
    }

    const noAnswer = sid === 0x3E && (uds[1] & 0x80) !== 0;

    if (tgt === FUNCTIONAL) {
      // The cluster does not answer functional (0xDF) requests on CAN (E-Sys "Read (ECU)"
      // found nothing), so every known ECU is asked physically instead.
      const out = [];
      for (const [esysAddr, can] of Object.entries(this.addrMap)) {
        try {
          const answers = await this.bridge.request(can, uds, { noAnswer });
          for (const a of answers) {
            // ECUs stay silent on functional requests they don't support (NRC 11, 12, 31)
            if (a.uds[0] === 0x7F && [0x11, 0x12, 0x31].includes(a.uds[2])) continue;
            out.push({ src: Number(esysAddr), uds: a.uds });
          }
        } catch (e) {
          this.log(`functional ${hex(uds)} to ${hex([can])} failed: ${e.message}`);
        }
      }
      if (!noAnswer) {
        const g = this.gatewayAnswer(uds);
        if (g && g[0] !== 0x7F) out.unshift({ src: GATEWAY, uds: g });
      }
      return out;
    }

    const can = this.addrMap[tgt];
    if (can === undefined) {
      this.log(`no ECU at ${hex([tgt])}, ignoring ${hex(uds)}`);
      return [];
    }
    try {
      const answers = await this.bridge.request(can, uds, { noAnswer });
      return answers.map((a) => ({ src: this.mapBack(a.src), uds: a.uds }));
    } catch (e) {
      this.log(`${hex([tgt])} ${hex(uds)} failed: ${e.message}`);
      // A lost frame looks like no answer. Stay silent then: the client resends on its own
      // (EDIABAS after ~1.2 s) and the retry's answer goes through, where a made-up reject
      // would abort the whole job (NCS coding) even though the retry succeeds.
      if (e.message === 'NO_ANSWER') return [];
      return [{ src: tgt, uds: neg(sid, 0x10) }];
    }
  }
}
