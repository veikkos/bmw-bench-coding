// HSFZ gateway stand-in: E-Sys connects to tcp://127.0.0.1:6801 as if it were a car's ZGW.
//   node gateway.js [--port COM9] [--map 60=86]
// See DESIGN.md. Logs go to the console and logs/YYYY-MM-DD.log.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Bridge, hex } from './lib/bridge.js';
import { Router } from './lib/router.js';
import { CTRL, TESTER, buildAck, buildDiag, TelegramDecoder } from './lib/hsfz.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let serialPath = 'COM9';
const addrMap = { 0x60: 0x86 };
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port') serialPath = args[++i];
  else if (args[i] === '--map') {
    const [k, v] = args[++i].split('=').map((x) => parseInt(x, 16));
    addrMap[k] = v;
  }
}

fs.mkdirSync(path.join(here, 'logs'), { recursive: true });
const logFile = fs.createWriteStream(path.join(here, 'logs', `${new Date().toISOString().slice(0, 10)}.log`), { flags: 'a' });
function log(msg) {
  const line = `${new Date().toISOString().slice(11, 23)} ${msg}`;
  console.log(line);
  logFile.write(line + '\n');
}

let bridge = null;
let router = null;
let client = null;
let vin = null;

function send(sock, buf, what) {
  if (!sock || sock.destroyed) return;
  log(`-> ${what} ${hex(buf)}`);
  sock.write(buf);
}

async function openBridge() {
  for (;;) {
    try {
      bridge = await Bridge.open(serialPath);
      break;
    } catch (e) {
      log(`bridge on ${serialPath}: ${e.message}, retrying in 2 s`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  bridge.on('log', (l) => log(`  ${l}`));
  bridge.on('unsolicited', (a) => log(`  unsolicited from ${hex([a.src])}: ${hex(a.uds)}`));
  bridge.on('pending', (a) => {
    const src = router.mapBack(a.src);
    send(client, buildDiag(src, TESTER, a.uds), `DIAG ${hex([src])}>F4 (pending)`);
  });
  bridge.on('close', () => {
    log('bridge disconnected');
    openBridge();
  });
  if (!vin) {
    try {
      const [a] = await bridge.request(addrMap[0x60], Buffer.from([0x22, 0xF1, 0x90]));
      vin = a.uds.subarray(3).toString('latin1');
    } catch (e) {
      log(`could not read the VIN from the cluster: ${e.message}`);
    }
  }
  router = new Router({ bridge, addrMap, vin, log });
  log(`bridge ready on ${serialPath}, cluster VIN ${vin ?? '?'}, map ${JSON.stringify(Object.fromEntries(Object.entries(addrMap).map(([k, v]) => [Number(k).toString(16), v.toString(16)])))}`);
}

// One request at a time per connection, in order
function serve(sock) {
  if (client && !client.destroyed) {
    log('new E-Sys connection replaces the old one');
    client.destroy();
  }
  client = sock;
  sock.setNoDelay(true);
  log(`E-Sys connected from ${sock.remoteAddress}:${sock.remotePort}`);
  const decoder = new TelegramDecoder();
  let chain = Promise.resolve();

  decoder.on('error', (e) => log(e.message));
  decoder.on('telegram', ({ ctrl, body, raw }) => {
    log(`<- ctrl ${ctrl.toString(16).padStart(4, '0')} ${hex(raw)}`);
    if (ctrl === CTRL.DIAG) {
      if (body.length < 3) return;
      const src = body[0];
      const tgt = body[1];
      const uds = body.subarray(2);
      send(sock, buildAck(raw), 'ACK');
      chain = chain.then(async () => {
        if (!router) { log('bridge not ready, request dropped'); return; }
        const answers = await router.handle(tgt, uds);
        for (const a of answers) send(sock, buildDiag(a.src, src, a.uds), `DIAG ${hex([a.src])}>${hex([src])}`);
      }).catch((e) => log(`request failed: ${e.stack}`));
    } else if (ctrl === CTRL.ALIVE) {
      send(sock, raw, 'ALIVE echo');
    } else {
      log(`unhandled control word ${ctrl.toString(16)}`);
    }
  });
  sock.on('data', (d) => decoder.push(d));
  sock.on('close', () => log('E-Sys disconnected'));
  sock.on('error', (e) => log(`socket error: ${e.message}`));
}

await openBridge();
net.createServer(serve).listen(6801, '127.0.0.1', () => log('listening on tcp://127.0.0.1:6801'));
