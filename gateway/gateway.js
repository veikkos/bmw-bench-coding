// HSFZ gateway stand-in: E-Sys (F-series) or EDIABAS with Interface = ENET (E-series, NCS Expert,
// Tool32) connects to tcp://127.0.0.1:6801 as if it were a car's ZGW.
//   node gateway.js [--car f02|e90] [--coding] [--port COM9] [--map 60=86]
// --car picks the CAN bitrate, keep-awake frames and address map (lib/cars.js), default f02.
// --coding sends the car's coding keep-awake frames instead (E90: "engine running", without which
// the cluster refuses coding writes; it lights warning lamps, so leave it off otherwise).
// See DESIGN.md. Logs go to the console and logs/YYYY-MM-DD.log.
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Bridge, hex } from './lib/bridge.js';
import { Router } from './lib/router.js';
import { carProfile } from './lib/cars.js';
import { CTRL, TESTER, buildAck, buildDiag, buildIdent, TelegramDecoder } from './lib/hsfz.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let serialPath = 'COM9';
let carName = 'f02';
let coding = false;
const mapOverrides = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port') serialPath = args[++i];
  else if (args[i] === '--car') carName = args[++i];
  else if (args[i] === '--coding') coding = true;
  else if (args[i] === '--map') {
    const [k, v] = args[++i].split('=').map((x) => parseInt(x, 16));
    mapOverrides[k] = v;
  }
}
const car = carProfile(carName, { coding });
const addrMap = { ...car.addrMap, ...mapOverrides };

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
      bridge = await Bridge.open(serialPath, car);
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
  if (car.readVin && !vin) {
    try {
      const [a] = await bridge.request(addrMap[0x60], Buffer.from([0x22, 0xF1, 0x90]));
      vin = a.uds.subarray(3).toString('latin1');
    } catch (e) {
      log(`could not read the VIN from the cluster: ${e.message}`);
    }
  }
  router = new Router({ bridge, addrMap, vin, log });
  if (coding && !car.coding) log(`--coding: ${car.name} has no coding keep-awake frames, using the normal ones`);
  log(`bridge ready on ${serialPath}, ${car.name}${car.coding ? ' (coding mode)' : ''} at ${car.bitrate} kbit/s, cluster VIN ${vin ?? '?'}, map ${JSON.stringify(Object.fromEntries(Object.entries(addrMap).map(([k, v]) => [Number(k).toString(16), v.toString(16)])))}`);
}

// One request at a time per connection, in order
function serve(sock) {
  if (client && !client.destroyed) {
    log('new client connection replaces the old one');
    client.destroy();
  }
  client = sock;
  sock.setNoDelay(true);
  log(`client connected from ${sock.remoteAddress}:${sock.remotePort}`);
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
  sock.on('close', () => log('client disconnected'));
  sock.on('error', (e) => log(`socket error: ${e.message}`));
}

// Control port of a real gateway. E-Sys with a gateway URL never opens it; EDIABAS (ENET) may.
// Logged so its traffic shows what it expects, alive checks are echoed.
function serveControl(sock) {
  log(`control port: client connected from ${sock.remoteAddress}:${sock.remotePort}`);
  const decoder = new TelegramDecoder();
  decoder.on('error', (e) => log(`control port: ${e.message}`));
  decoder.on('telegram', ({ ctrl, raw }) => {
    log(`control port <- ctrl ${ctrl.toString(16).padStart(4, '0')} ${hex(raw)}`);
    if (ctrl === CTRL.ALIVE) send(sock, raw, 'control port ALIVE echo');
  });
  sock.on('data', (d) => decoder.push(d));
  sock.on('close', () => log('control port: client disconnected'));
  sock.on('error', (e) => log(`control port socket error: ${e.message}`));
}

await openBridge();
net.createServer(serve).listen(6801, '127.0.0.1', () => log('listening on tcp://127.0.0.1:6801'));
net.createServer(serveControl).listen(6811, '127.0.0.1', () => log('control port on tcp://127.0.0.1:6811'));

// Vehicle identification over UDP 6811 (EDIABAS ENET looks for gateways this way)
const ident = dgram.createSocket({ type: 'udp4', reuseAddr: true });
ident.on('message', (msg, rinfo) => {
  log(`ident <- ${rinfo.address}:${rinfo.port} ${hex(msg)}`);
  if (msg.length >= 6 && msg.readUInt16BE(4) === CTRL.IDENT) {
    const answer = buildIdent(vin ?? 'BENCH000000000000');
    log(`ident -> ${hex(answer)}`);
    ident.send(answer, rinfo.port, rinfo.address);
  }
});
ident.on('error', (e) => log(`ident socket error: ${e.message}`));
ident.bind(6811, () => log('vehicle ident on udp 6811'));
