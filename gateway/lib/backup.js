// Reads coding groups with UDS 22 and keeps track of the ones it could not read, so that a backup
// with holes in it is never taken for a full one.
import { hex } from './bridge.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const name = (id) => id.toString(16).toUpperCase().padStart(4, '0');

// Returns { groups: [{ id, data }], failed: [{ id, reason }], aborted }
export async function readGroups(bridge, addr, {
  from = 0x3000, to = 0x37FF, tries = 5, timeoutMs = 1000, retryMs = 100, maxSilent = 5, onGroup = () => {},
} = {}) {
  const groups = [];
  const failed = [];
  let silent = 0;
  for (let id = from; id <= to; id++) {
    const req = Buffer.from([0x22, id >> 8, id & 0xFF]);
    let reason = null;
    for (let t = 0; t < tries; t++) {
      if (t) await sleep(retryMs);
      let u;
      try {
        u = (await bridge.request(addr, req, { timeoutMs }))[0]?.uds;
      } catch (e) {
        if (e.message === 'BRIDGE_CLOSED') throw e;
        reason = e.message;
        continue;
      }
      if (u?.[0] === 0x62 && u[1] === req[1] && u[2] === req[2]) {
        const g = { id, data: u.subarray(3) };
        groups.push(g);
        onGroup(g);
        reason = null;
        break;
      }
      if (u?.[0] === 0x7F && u[1] === 0x22 && u[2] === 0x31) { reason = null; break; }  // no such group
      reason = `answer ${hex(u ?? [])}`;  // 7F 22 21 = busy, the F40 gives it often
    }
    if (reason) failed.push({ id, reason });
    silent = reason === 'NO_ANSWER' || reason === 'TX_FAIL' ? silent + 1 : 0;
    if (silent >= maxSilent) return { groups, failed, aborted: `no answer since ${name(id - silent + 1)}` };
  }
  return { groups, failed, aborted: null };
}

export const groupLine = ({ id, data }) => `${name(id)} [${data.length}] ${hex(data)}`;
export const failedLine = ({ id, reason }) => `# ${name(id)} NOT READ: ${reason}`;
