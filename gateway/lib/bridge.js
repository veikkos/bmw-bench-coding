// PC side of the bridge sketch: whole diagnostic requests in, whole answers out.
import { EventEmitter } from 'node:events';
import { SerialPort } from 'serialport';
import { encodeFrame, FrameDecoder, TYPE, ERR_NAMES, CONFIG_STATUS } from './bridge-proto.js';
import { encodeConfig } from './cars.js';

const hex = (b) => Buffer.from(b).toString('hex').toUpperCase().replace(/(..)(?!$)/g, '$1 ');
export { hex };

const isPending = (uds) => uds.length >= 3 && uds[0] === 0x7F && uds[2] === 0x78;

export class Bridge extends EventEmitter {
  // Opens the port, checks the firmware and starts CAN with the car's bitrate and keep-awake frames
  static async open(path, car, { helloTimeoutMs = 3000 } = {}) {
    const port = new SerialPort({ path, baudRate: 115200, autoOpen: false, hupcl: false });
    await new Promise((res, rej) => port.open((e) => (e ? rej(e) : res())));
    await new Promise((res) => port.set({ dtr: true, rts: false }, () => res()));
    const bridge = new Bridge(port);
    try {
      const id = await bridge.hello(helloTimeoutMs);
      if (id !== 'GWB2') throw new Error(`bridge firmware is "${id}", expected GWB2: reflash with bridge/build.ps1 -Upload`);
      await bridge.configure(car);
    } catch (e) {
      await bridge.close();
      throw e;
    }
    return bridge;
  }

  constructor(stream) {
    super();
    this.stream = stream;
    this.queue = [];
    this.current = null;
    this.decoder = new FrameDecoder();
    this.decoder.on('frame', (f) => this.onFrame(f));
    this.decoder.on('garbage', (g) => this.emit('log', `serial garbage: ${hex(g)}`));
    stream.on('data', (d) => this.decoder.push(d));
    stream.on('close', () => {
      this.closed = true;
      const err = new Error('BRIDGE_CLOSED');
      if (this.current) this.finish(err);
      for (const q of this.queue.splice(0)) q.reject(err);
      this.emit('close');
    });
    stream.on('error', (e) => this.emit('log', `serial error: ${e.message}`));
  }

  hello(timeoutMs) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.off('hello', ok);
        reject(new Error('no HELLO from the bridge: is the bridge sketch flashed?'));
      }, timeoutMs);
      const ok = (v) => { clearTimeout(t); resolve(v); };
      this.once('hello', ok);
      this.stream.write(encodeFrame(TYPE.HELLO, Buffer.alloc(0)));
    });
  }

  configure(car, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.off('config', done);
        reject(new Error('no CONFIG answer from the bridge'));
      }, timeoutMs);
      const done = (st) => {
        clearTimeout(t);
        if (st === 0) resolve();
        else reject(new Error(`bridge CONFIG failed: ${CONFIG_STATUS[st] ?? st}`));
      };
      this.once('config', done);
      this.stream.write(encodeFrame(TYPE.CONFIG, encodeConfig(car)));
    });
  }

  close() {
    return new Promise((res) => (this.stream.isOpen === false ? res() : this.stream.close(() => res())));
  }

  // Resolves with the final answer(s): [{src, uds}]. Skips over 7F xx 78 (emits 'pending').
  request(addr, uds, { timeoutMs = 2000, functional = false, noAnswer = false, totalMs = 10000 } = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new Error('BRIDGE_CLOSED')); return; }
      this.queue.push({ addr, uds: Buffer.from(uds), timeoutMs, functional, noAnswer, totalMs, resolve, reject });
      this.next();
    });
  }

  next() {
    if (this.current || !this.queue.length) return;
    const c = (this.current = this.queue.shift());
    c.answers = [];
    c.started = Date.now();
    this.stream.write(encodeFrame(TYPE.REQ, Buffer.concat([Buffer.from([c.addr]), c.uds])));
    if (c.noAnswer) { c.timer = setTimeout(() => this.finish(), 50); return; }
    this.arm(c.timeoutMs);
  }

  arm(ms) {
    const c = this.current;
    clearTimeout(c.timer);
    c.timer = setTimeout(() => {
      if (c.functional || c.answers.length) this.finish();
      else this.finish(new Error('NO_ANSWER'));
    }, ms);
  }

  finish(err) {
    const c = this.current;
    if (!c) return;
    clearTimeout(c.timer);
    this.current = null;
    if (err) c.reject(err); else c.resolve(c.answers);
    setImmediate(() => this.next());
  }

  onFrame({ type, payload }) {
    if (type === TYPE.HELLO) { this.emit('hello', payload.toString('latin1')); return; }
    if (type === TYPE.CONFIG) { this.emit('config', payload[0]); return; }
    if (type === TYPE.LOG) { this.emit('log', `bridge: ${payload.toString('latin1')}`); return; }
    const c = this.current;
    if (type === TYPE.ERR) {
      const name = ERR_NAMES[payload[0]] || `ERR_${payload[0]}`;
      this.emit('log', `bridge error ${name} addr ${hex([payload[1]])}`);
      if (c && !c.noAnswer) this.finish(new Error(name));
      return;
    }
    if (type !== TYPE.RESP || payload.length < 1) return;
    const ans = { src: payload[0], uds: payload.subarray(1) };
    if (!c || c.noAnswer) { this.emit('unsolicited', ans); return; }
    if (isPending(ans.uds)) {
      this.emit('pending', ans);
      const left = c.totalMs - (Date.now() - c.started);
      this.arm(Math.max(100, Math.min(5000, left)));
      return;
    }
    c.answers.push(ans);
    if (c.functional) return;  // collect until the window closes
    this.finish();
  }
}
