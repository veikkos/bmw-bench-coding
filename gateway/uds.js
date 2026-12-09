// Diagnostic requests to the cluster through the bridge sketch.
//   node uds.js [--car f02|e90] [--port COM9] [--addr 86] [--coding] "22 F1 90" "10 03" ...
//   node uds.js [--car f02] [--port COM9] [--addr 86] backup <file>   reads UDS 22 3000..37FF (F-series)
// --addr defaults to where the car's cluster answers (cars.js).
// --coding sends the car's codingKeepAwake frames, like gateway.js --coding (E90: writes need them).
// Run it while gateway.js is stopped: both need the serial port.
import fs from 'node:fs';
import { Bridge, hex } from './lib/bridge.js';
import { carProfile } from './lib/cars.js';

const args = process.argv.slice(2);
let port = 'COM9';
let carName = 'f02';
let addr = null;
let coding = false;
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port') port = args[++i];
  else if (args[i] === '--car') carName = args[++i];
  else if (args[i] === '--addr') addr = parseInt(args[++i], 16);
  else if (args[i] === '--coding') coding = true;
  else rest.push(args[i]);
}
if (!rest.length) {
  console.log('usage: node uds.js [--car f02|e90] [--port COM9] [--addr 86] [--coding] "22 F1 90" ... | backup <file>');
  process.exit(1);
}

const parse = (s) => Buffer.from(s.trim().split(/\s+/).map((b) => parseInt(b, 16)));

const car = carProfile(carName, { coding });
addr ??= car.addrMap[0x60];
const bridge = await Bridge.open(port, car);
console.log(`bridge on ${port}, ${car.name}${car.coding ? ' (coding mode)' : ''} at ${car.bitrate} kbit/s, cluster at ${hex([addr])}`);
bridge.on('log', (l) => console.log(`  (${l})`));
bridge.on('pending', (a) => console.log(`  (response pending from ${hex([a.src])})`));

try {
  if (rest[0] === 'backup') {
    const file = rest[1] || `coding_backup_${new Date().toISOString().slice(0, 10)}.txt`;
    const lines = [];
    for (let id = 0x3000; id <= 0x37FF; id++) {
      const req = Buffer.from([0x22, id >> 8, id & 0xFF]);
      let ans;
      try { ans = await bridge.request(addr, req, { timeoutMs: 300 }); } catch (e) { continue; }
      const u = ans[0]?.uds;
      if (!u || u[0] !== 0x62) continue;
      const data = u.subarray(3);
      const line = `${id.toString(16).toUpperCase()} [${data.length}] ${hex(data)}`;
      lines.push(line);
      console.log(line);
    }
    fs.writeFileSync(file, lines.join('\n') + '\n');
    console.log(`${lines.length} groups written to ${file}`);
  } else {
    for (const r of rest) {
      const req = parse(r);
      try {
        const ans = await bridge.request(addr, req, { functional: addr === 0xDF });
        if (!ans.length) console.log(`${hex(req)}  ->  (no answer)`);
        for (const a of ans) console.log(`${hex(req)}  ->  ${addr === 0xDF ? `[${hex([a.src])}] ` : ''}${hex(a.uds)}`);
      } catch (e) {
        console.log(`${hex(req)}  ->  ${e.message}`);
      }
    }
  }
} finally {
  await bridge.close();
}
