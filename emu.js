// Emulator host: wraps core.wasm and understands the common file formats.
// Works in the browser and in Node (used for tests).
class Emu {
  static async create(wasm, roms) {
    const e = new Emu();
    const nop = () => 0;
    const imports = { env: { tape_trap: () => e._tapeTrap(), disk_load: () => e._diskLoad(), drive_call: a => e._driveCall(a) },
      wasi_snapshot_preview1: new Proxy({}, { get: () => nop }) };
    const { instance } = await WebAssembly.instantiate(wasm, imports);
    e.x = instance.exports;
    if (e.x._initialize) e.x._initialize();
    e.setRoms(roms);
    e.rate = 44100;
    return e;
  }
  get mem() { return new Uint8Array(this.x.memory.buffer); }
  setRoms(r) { ['zx', 'basic', 'kernal', 'chars'].forEach((k, i) => { if (r[k]) this.mem.set(r[k], this.x.rom_ptr(i)); }); if (r.basic) this.x.set_free_roms(r.basic[0x7AE] === 0x20 && r.basic[0x7AF] === 0x2C ? 0 : 1); }
  put(bytes) { const p = this.x.alloc(bytes.length + 16); this.mem.set(bytes, p); return p; }

  boot(machine) {            // 'zx' or 'c64'
    this.machine = machine; this.tape = null; this.disk = null; this.queue = []; this.busy = false; this.note = ''; this.drive = null; this.log = [];
    this.x.boot(machine === 'zx' ? 0 : 1, this.rate); this.x.set_drive(0);
  }
  frame() {                  // one 50 Hz frame
    const q = this.queue[0];
    if (q && --q.wait <= 0) { this.queue.shift(); q.fn(); }
    this.x.run(20000);
    if (this.tape) this._tapeWatch();
    if (this.disk) { this.polls = this.x.drive_polls() > 150 ? (this.polls || 0) + 1 : 0; if (this.polls === 150) this.note = 'Spelet försöker läsa disketten med en egen snabbladdare, och det stöds inte. Pröva en .crt- eller .prg-version.'; }
    // "busy" means: run unthrottled and silent (start-up, typing, tape loading)
    this.busy = this.queue.some(q => q.fast) || !!(this.tape && this.x.tape_running()) || (this.ctape && !!this.x.cmotor());
  }
  audio() { const n = this.x.audio_take(); return new Float32Array(this.x.memory.buffer, this.x.audio_ptr(), n).slice(); }
  video() { const p = this.x.video(), w = this.x.vw(), h = this.x.vh(); return { w, h, data: new Uint8ClampedArray(this.x.memory.buffer, p, w * h * 4) }; }
  later(wait, fn) { this.queue.push({ wait, fn, fast: true }); }
  // chords: [[keys...], ...]; each chord is held for 3 frames
  type(chords) { for (const c of chords) { this.later(10, () => c.forEach(k => this.x.key(k, 1))); this.later(5, () => c.forEach(k => this.x.key(k, 0))); } }

  /* ---------- loading ---------- */
  static kind(name) {
    const x = (name.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
    return { tzx: 'zx', z80: 'zx', sna: 'zx', prg: 'c64', d64: 'c64', t64: 'c64', p00: 'c64', crt: 'c64' }[x] || null;
  }
  static machineOf(name, bytes) {
    if (/\.tap$/i.test(name)) return String.fromCharCode(...bytes.slice(0, 12)) === 'C64-TAPE-RAW' ? 'c64' : 'zx';
    return Emu.kind(name);
  }
  load(name, bytes) {
    const ext = name.split('.').pop().toLowerCase(), m = Emu.machineOf(name, bytes);
    if (!m) throw Error('Okänt filformat: .' + ext);
    this.x.cart_set(-1, 0, 1); this.ctape = false;
    if (ext === 'crt') return this._crt(bytes);
    this.boot(m);
    if (m === 'zx') {
      if (ext === 'z80') { const p = this.put(bytes); const ok = this.x.z80file(p, bytes.length); this.x.dealloc(p); if (!ok) throw Error('Snapshoten är för en annan Spectrum-modell än 48K.'); return; }
      if (ext === 'sna') return this._sna(bytes);
      this._setTape(ext === 'tzx' ? Emu.parseTzx(bytes) : Emu.parseTap(bytes));
      this.later(100, () => {});
      this.type([[0x6A], [0x0F, 0x70], [0x0F, 0x70], [0x0D]]);     // LOAD "" ENTER
      return;
    }
    if (ext === 'tap') { this.ctape = true; this.later(150, () => { const p = this.put(bytes); if (!this.x.ctape(p, bytes.length)) this.note = 'Bandet gick inte att läsa.'; this.x.basic_load(); }); return; }
    let prg = bytes;
    if (ext === 'p00') prg = bytes.slice(26);
    if (ext === 't64') prg = Emu.t64(bytes);
    if (ext === 'd64') { this.disk = Emu.d64(bytes); this.drive = new Drive(bytes, this.disk, t => this.log.push(t)); this.x.set_drive(1); const f = this.disk.find(f => f.type === 2); if (!f) throw Error('Hittade inget program på disketten.'); prg = f.data; }
    this._prg(prg);
  }
  _prg(prg) {
    this.later(150, () => {
      const p = this.put(prg), at = prg[0] | prg[1] << 8;
      this.x.prg(p, prg.length); this.x.dealloc(p);
      this.x.poke(0xBA, 8);
      if (at < 0x0900) {
        const sys = Emu.basicSys(prg);                              // "10 SYS nnnn" starts directly
        if (sys) this.x.basic_sys(sys); else this.x.basic_run();
      } else this.x.basic_sys(at);
    });
    this.later(3, () => {});
  }
  static basicSys(p) {
    let i = 6; while (p[i] === 0x20 || p[i] === 0x3A) i++;
    if (p[i++] !== 0x9E) return 0;
    while (p[i] === 0x20 || p[i] === 0x28) i++;
    let n = 0; while (p[i] >= 0x30 && p[i] <= 0x39) n = n * 10 + p[i++] - 48;
    while (p[i] === 0x20 || p[i] === 0x29) i++;
    return (p[i] === 0 || p[i] === 0x3A || p[i] === 0x8F) && n > 255 && n < 65536 ? n : 0;
  }
  _sna(b) {
    if (b.length < 49179) throw Error('Ofullständig .sna-fil.');
    this.mem.set(b.subarray(27, 49179), this.x.ram());
    const w = i => b[i] | b[i + 1] << 8, s = this.x.zset;
    s(11, b[0] << 8 | b[20]); s(10, w(1)); s(9, w(3)); s(8, w(5)); s(7, w(7)); s(3, w(9)); s(2, w(11)); s(1, w(13)); s(5, w(15)); s(4, w(17));
    s(13, b[19] >> 2 & 1); s(0, w(21)); let sp = w(23); s(12, b[25]); s(14, b[26]);
    const pc = this.x.peek(sp) | this.x.peek(sp + 1 & 0xFFFF) << 8; s(6, sp + 2 & 0xFFFF); s(15, pc);
  }
  _crt(b) {
    const dv = new DataView(b.buffer, b.byteOffset, b.length);
    if (String.fromCharCode(...b.slice(0, 11)) !== 'C64 CARTRID') throw Error('Ogiltig .crt-fil.');
    const type = dv.getUint16(0x16), exrom = b[0x18], game = b[0x19];
    if (![0, 5, 15, 17, 19, 32, 57, 60, 85].includes(type)) throw Error('Modultyp ' + type + ' stöds inte än.');
    const at = this.x.cart_buf(); this.mem.fill(0xFF, at, at + 128 * 0x4000);
    let i = dv.getUint32(0x10), top = 0;
    while (i + 16 <= b.length && String.fromCharCode(...b.slice(i, i + 4)) === 'CHIP') {
      const len = dv.getUint32(i + 4), bank = dv.getUint16(i + 10) & 127, addr = dv.getUint16(i + 12), size = dv.getUint16(i + 14);
      const d = b.subarray(i + 16, i + 16 + size), o = at + bank * 0x4000; top = Math.max(top, bank + 1);
      if (type === 5 && size <= 0x2000) { this.mem.set(d, o); this.mem.set(d, o + 0x2000); }           // Ocean banks show up in both halves
      else if (size <= 0x1000) { const h = o + (addr >= 0xA000 ? 0x2000 : 0); this.mem.set(d, h + (addr & 0x1000)); if (!(addr & 0x1000)) this.mem.set(d, h + 0x1000); }
      else this.mem.set(d.subarray(0, 0x4000), o + (addr >= 0xA000 ? 0x2000 : 0));
      i += Math.max(16, len);
    }
    if (!top) throw Error('Modulfilen är tom.');
    const mode = type === 32 ? 3 : type === 85 ? 2 : type === 0 || type === 5 ? (exrom ? (game ? 0 : 3) : game ? 1 : 2) : 1;
    this.x.cart_set(type, mode, top);
    this.boot('c64');
  }

  /* ---------- C64 disk ---------- */
  static d64(b) {
    const off = (t, s) => { let n = 0; for (let i = 1; i < t; i++) n += i < 18 ? 21 : i < 25 ? 19 : i < 31 ? 18 : 17; return (n + s) * 256; };
    const chain = (t, s) => { const out = [], seen = new Set(); while (t && t <= 40 && !seen.has(t * 32 + s)) { seen.add(t * 32 + s); const o = off(t, s); if (o + 256 > b.length) break; t = b[o]; s = b[o + 1]; out.push(...b.subarray(o + 2, t ? o + 256 : o + s + 1)); } return new Uint8Array(out); };
    const files = [], seen = new Set(); let t = 18, s = 1;
    while (t && !seen.has(t * 32 + s)) {
      seen.add(t * 32 + s); const o = off(t, s); if (o + 256 > b.length) break;
      for (let i = 0; i < 8; i++) { const e = o + i * 32, type = b[e + 2]; if (!(type & 7)) continue;
        files.push({ type: type & 7, name: [...b.subarray(e + 5, e + 21)].filter(c => c !== 0xA0), get data() { return this._d ??= chain(b[e + 3], b[e + 4]); } }); }
      t = b[o]; s = b[o + 1];
    }
    return files;
  }
  static t64(b) {
    const w = i => b[i] | b[i + 1] << 8, n = Math.max(1, w(0x24));
    for (let i = 0; i < n; i++) { const e = 64 + i * 32; if (!b[e]) continue; const a = w(e + 2), off = w(e + 8) | w(e + 10) << 16; let end = w(e + 4); let len = end - a; if (len <= 0 || n === 1) len = Math.min(b.length - off, 65536 - a); return new Uint8Array([a & 255, a >> 8, ...b.subarray(off, off + len)]); }
    throw Error('Tom .t64-fil.');
  }
  _diskLoad() {              // KERNAL LOAD from device 8+ is served straight from the image
    if (!this.disk) return 0;
    const pk = a => this.x.peek(a); if (pk(0xBA) < 8 || this.x.creg(0) & 1) return 0;
    const n = pk(0xB7), at = pk(0xBB) | pk(0xBC) << 8; let name = []; for (let i = 0; i < n; i++) name.push(pk(at + i));
    const c = name.indexOf(0x3A); if (c >= 0) name = name.slice(c + 1);
    const hit = f => { for (let i = 0; i < name.length; i++) { if (name[i] === 0x2A) return true; if (name[i] !== 0x3F && name[i] !== f.name[i]) return false; } return f.name.length === name.length; };
    const f = this.disk.find(f => f.type === 2 && hit(f)); this.log.push('LOAD ' + String.fromCharCode(...name) + (f ? '' : ' (finns inte)')); if (!f) return 2;
    const d = f.data, x = this.x.creg(1), y = this.x.creg(2); let a = pk(0xB9) ? d[0] | d[1] << 8 : x | y << 8;
    for (let i = 2; i < d.length; i++) this.x.poke(a++ & 0xFFFF, d[i]);
    this.x.poke(0xAE, a & 255); this.x.poke(0xAF, a >> 8 & 255); return 1;
  }

  _driveCall(a) {
    const x = this.x, A = x.creg(0), X = x.creg(1), pk = n => x.peek(n), st = v => x.poke(0x90, v), d = this.drive; if (!d) return -1;
    const open = d.files, dev = v => (v & 31) >= 8;
    const read = sa => { const [b, end] = d.read(sa); st(end ? 0x40 : 0); return b; };
    if (d.wantsCode && !d.told) { d.told = true; this.note = 'Spelet vill köra egen kod i diskettstationen (snabbladdare), och det stöds inte. Pröva en .crt- eller .prg-version.'; }
    switch (a) {
      case 0xFFC0: { if (!dev(pk(0xBA))) return -1; const n = pk(0xB7), at = pk(0xBB) | pk(0xBC) << 8, sa = pk(0xB9) & 15; open.set(pk(0xB8), sa); st(0); d.open(sa, Array.from({ length: n }, (_, i) => pk(at + i))); return A; }
      case 0xFFC3: if (!open.has(A)) return -1; d.close(open.get(A)); open.delete(A); return A;
      case 0xFFC6: if (!open.has(X)) return -1; d.input = open.get(X); return A;
      case 0xFFC9: if (!open.has(X)) return -1; d.output = open.get(X); return A;
      case 0xFFCC: if (d.output != null) d.flush(d.output); d.input = d.output = null; return -1;
      case 0xFFCF: case 0xFFE4: return d.input == null ? -1 : read(d.input);
      case 0xFFD2: if (d.output == null) return -1; d.write(d.output, A); return A;
      // serial bus level
      case 0xFFB1: d.bus = dev(A) ? 'listen' : null; if (!d.bus) return -1; st(0); return A;
      case 0xFFB4: d.bus = dev(A) ? 'talk' : null; if (!d.bus) return -1; st(0); return A;
      case 0xFF93: if (d.bus !== 'listen') return -1; d.sa = A & 15; d.naming = (A & 0xF0) === 0xF0 ? [] : null; if ((A & 0xF0) === 0xE0) d.close(d.sa); return A;
      case 0xFF96: if (d.bus !== 'talk') return -1; d.sa = A & 15; return A;
      case 0xFFA8: if (d.bus !== 'listen') return -1; if (d.naming) d.naming.push(A); else d.write(d.sa, A); return A;
      case 0xFFAE: if (d.bus !== 'listen') return -1; if (d.naming) d.open(d.sa, d.naming); else d.flush(d.sa); d.naming = null; d.bus = null; return A;
      case 0xFFA5: if (d.bus !== 'talk') return -1; return read(d.sa);
      case 0xFFAB: if (d.bus !== 'talk') return -1; d.bus = null; return A;
    }
    return -1;
  }
  // What a stuck game was doing, short enough for a screenshot
  report(name) {
    const x = this.x, h = (v, n = 2) => (v & (n === 4 ? 0xFFFF : 0xFF)).toString(16).toUpperCase().padStart(n, '0'), at = a => h(x.peek(a & 0xFFFF)), run = (a, n) => Array.from({ length: n }, (_, i) => at(a + i)).join(' '), v16 = a => h(x.peek(a) | x.peek(a + 1) << 8, 4);
    if (this.machine === 'zx') { const pc = x.zreg(4); return [name, 'Spectrum', `PC ${h(pc, 4)} SP ${h(x.zreg(3), 4)}`, run(pc - 8, 24), this.tape ? `Band ${this.tape.pos}/${this.tape.blocks.length}` : ''].filter(Boolean).join('\n'); }
    const c = x.cart_state(), v = new Int32Array(x.memory.buffer, c, 4), pcs = []; for (let i = 0; i < 12; i++) { x.run(40); x.audio_take(); pcs.push(h(x.creg(3), 4)); }
    const pc = x.creg(3);
    return [name, `C64 modul ${v[0]} banker ${v[1]} bank ${v[2]} läge ${v[3]}`, `A ${h(x.creg(0))} X ${h(x.creg(1))} Y ${h(x.creg(2))} port ${h(x.cpu_port())}`, 'PC ' + pcs.join(' '), run(pc - 8, 24),
      `IRQ ${v16(0x314)} NMI ${v16(0x318)} FFFE ${v16(0xFFFE)}`, `D011 ${h(x.io_peek(0xD011))} D016 ${h(x.io_peek(0xD016))} D018 ${h(x.io_peek(0xD018))} DD00 ${h(x.io_peek(0xDD00))}/${h(x.io_peek(0xDD02))}`,
      'ROM ' + Array.from({ length: 12 }, (_, i) => h(x.rom_call(i), 4)).join(' '), ...(this.ctape ? [`Band ${x.ctape_pos(0)}/${x.ctape_pos(1)} motor ${x.cmotor()} port ${h(x.ctape_pos(2))}`] : []), ...(this.log.length ? ['Disk: ' + this.log.slice(-8).join(' | ')] : [])].join('\n');
  }

  /* ---------- Spectrum tape ---------- */
  // A tape is a list of blocks: {data?, pulses:[...]}; pulse words are described in core.c
  static dataPulses(out, d, { zero = 855, one = 1710, last = 8 }) {
    for (let i = 0; i < d.length; i++) for (let b = 7, z = i === d.length - 1 ? 8 - last : 0; b >= z; b--) { const p = d[i] >> b & 1 ? one : zero; out.push(p, p); }
  }
  static pause(out, ms) { if (ms) { out.push(3500, (0x80000000 | Math.min(ms * 3500, 0x3FFFFFFF)) >>> 0); } }
  static std(d, ms = 1000) {
    const p = []; for (let i = 0; i < (d[0] < 128 ? 8063 : 3223); i++) p.push(2168);
    p.push(667, 735); Emu.dataPulses(p, d, {}); Emu.pause(p, ms); return { data: d, pulses: p };
  }
  static parseTap(b) { const t = []; for (let i = 0; i + 2 <= b.length;) { const n = b[i] | b[i + 1] << 8; if (n) t.push(Emu.std(b.subarray(i + 2, i + 2 + n))); i += 2 + n; } return t; }
  static parseTzx(b) {
    if (String.fromCharCode(...b.slice(0, 7)) !== 'ZXTape!') throw Error('Ogiltig .tzx-fil.');
    const t = [], w = i => b[i] | b[i + 1] << 8, w3 = i => w(i) | b[i + 2] << 16, w4 = i => w3(i) + b[i + 3] * 16777216;
    let i = 10, loop = 0, times = 0;
    while (i < b.length) {
      const id = b[i++], p = [];
      if (id === 0x10) { const n = w(i + 2); t.push(Emu.std(b.subarray(i + 4, i + 4 + n), w(i))); i += 4 + n; }
      else if (id === 0x11) { const n = w3(i + 15), d = b.subarray(i + 18, i + 18 + n), pilot = w(i); for (let k = w(i + 10); k > 0; k--) p.push(pilot); p.push(w(i + 2), w(i + 4));
        Emu.dataPulses(p, d, { zero: w(i + 6), one: w(i + 8), last: b[i + 12] }); Emu.pause(p, w(i + 13)); t.push({ data: d, pulses: p }); i += 18 + n; }
      else if (id === 0x12) { for (let k = w(i + 2); k > 0; k--) p.push(w(i)); t.push({ pulses: p }); i += 4; }
      else if (id === 0x13) { for (let k = 0; k < b[i]; k++) p.push(w(i + 1 + k * 2)); t.push({ pulses: p }); i += 1 + b[i] * 2; }
      else if (id === 0x14) { const n = w3(i + 7), d = b.subarray(i + 10, i + 10 + n); Emu.dataPulses(p, d, { zero: w(i), one: w(i + 2), last: b[i + 4] }); Emu.pause(p, w(i + 5)); t.push({ pulses: p }); i += 10 + n; }
      else if (id === 0x15) { const n = w3(i + 5), T = w(i); let lv = -1, run = 0; for (let k = 0; k < n; k++) for (let q = 7; q >= (k === n - 1 ? 8 - b[i + 4] : 0); q--) { const v = b[i + 8 + k] >> q & 1; if (v === lv) run += T; else { if (run) p.push(run); lv = v; run = T; } } p.push(run); t.push({ pulses: p }); i += 8 + n; }
      else if (id === 0x20) { const ms = w(i); if (ms) { Emu.pause(p, ms); t.push({ pulses: p }); } else t.push({ pulses: [], stop: true }); i += 2; }
      else if (id === 0x24) { times = w(i); i += 2; loop = i; }
      else if (id === 0x25) { if (--times > 0) i = loop; }
      else if (id === 0x2A) { t.push({ pulses: [], stop: true }); i += 4; }
      else if (id === 0x22) { }
      else if (id === 0x21 || id === 0x30) i += 1 + b[i];
      else if (id === 0x23) i += 2;
      else if (id === 0x31) i += 2 + b[i + 1];
      else if (id === 0x32 || id === 0x28) i += 2 + w(i);
      else if (id === 0x33) i += 1 + b[i] * 3;
      else if (id === 0x35) i += 20 + w4(i + 16);
      else if (id === 0x5A) i += 9;
      else i += 4 + w4(i);
    }
    return t;
  }
  _setTape(blocks) {
    let n = 1; for (const b of blocks) { b.at = n; n += b.pulses.length; }
    const p = this.x.alloc(n * 4 + 8), v = new Uint32Array(this.x.memory.buffer, p, n + 1);
    v[0] = 1; for (const b of blocks) v.set(b.pulses, b.at); v[n] = 1;
    if (this.tapePtr) this.x.dealloc(this.tapePtr); this.tapePtr = p;
    this.x.tape_set(p, n); this.tape = { blocks, pos: 0, hot: 0, cold: 0 };
  }
  _tapeTrap() {              // the ROM's own loader: copy the block in one go
    const t = this.tape; if (!t) return 0;
    if (this.x.tape_running()) this._tapeHalt();
    while (t.pos < t.blocks.length && !t.blocks[t.pos].data) { if (t.blocks[t.pos].pulses.length > 400) return 0; t.pos++; }
    const b = t.blocks[t.pos]; if (!b) return 0;
    t.pos++;
    const d = b.data, x = this.x, af = x.zreg(0), len = x.zreg(1), ix = x.zreg(2);
    if (d[0] !== af >> 8) return 2;
    const n = Math.min(len, d.length - 1);
    if (af & 1) for (let i = 0; i < n; i++) x.poke(ix + i & 0xFFFF, d[i + 1]);
    x.zset(4, ix + n & 0xFFFF); x.zset(2, len - n);
    return n === len ? 1 : 2;
  }
  _tapeWatch() {             // other loaders: play the real pulses while something listens
    const t = this.tape, r = this.x.tape_reads(), b = t.blocks;
    if (!this.x.tape_running()) {
      if (t.pos >= b.length) return;
      t.hot = t.hot * 0.9 + r;                 // decaying count of edge-polling reads
      if (t.pos > 0 ? t.hot > 350 : t.hot > 4000) { while (b[t.pos] && !b[t.pos].pulses.length) t.pos++; if (b[t.pos]) this.x.tape_play(b[t.pos].at); t.cold = t.hot = 0; }
    } else {
      t.cold = r < 100 ? t.cold + 1 : 0;
      const at = this.x.tape_pos(); let i = t.pos; while (b[i + 1] && b[i + 1].at <= at) i++;
      if (t.cold > 100 || (i > t.pos && b[i].stop)) this._tapeHalt(); else t.pos = i;
    }
    if (!this.x.tape_running() && this.x.tape_pos() >= (b.at(-1).at + b.at(-1).pulses.length)) t.pos = b.length;
  }
  _tapeHalt() {
    const t = this.tape, at = this.x.tape_pos(), b = t.blocks; this.x.tape_stop();
    let i = t.pos; while (b[i + 1] && b[i + 1].at <= at) i++;
    t.pos = b[i] && at > b[i].at + b[i].pulses.length / 2 ? i + 1 : i;
  }
  tapeProgress() { return this.tape && this.tape.blocks.length ? this.tape.pos / this.tape.blocks.length : 0; }

  /* ---------- save states ---------- */
  save() { const p = this.x.state_ptr(), c = this.x.cart_state(); return { m: this.machine, cart: [...this.mem.slice(c, c + this.x.cart_state_len())], d: this.mem.slice(p, p + this.x.state_len()) }; }
  restore(s) {
    if (s.m !== this.machine || s.d.length !== this.x.state_len()) return false;
    if (s.cart && s.cart.length === this.x.cart_state_len()) this.mem.set(s.cart, this.x.cart_state());
    const p = this.put(s.d); this.x.state_import(p); this.x.dealloc(p); this.queue = []; return true;
  }

  /* ---------- zip ---------- */
  static async unzip(b) {
    const dv = new DataView(b.buffer, b.byteOffset, b.length), out = []; let e = b.length - 22;
    while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw Error('Trasig zip-fil.');
    let n = dv.getUint16(e + 10, true), i = dv.getUint32(e + 16, true);
    while (n--) {
      const how = dv.getUint16(i + 10, true), cs = dv.getUint32(i + 20, true), nl = dv.getUint16(i + 28, true), xl = dv.getUint16(i + 30, true), cl = dv.getUint16(i + 32, true), lo = dv.getUint32(i + 42, true);
      const name = new TextDecoder().decode(b.subarray(i + 46, i + 46 + nl)); i += 46 + nl + xl + cl;
      if (name.endsWith('/') || name.startsWith('__MACOSX')) continue;
      const s = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true), raw = b.slice(s, s + cs);
      out.push({ name: name.split('/').pop(), data: how === 0 ? raw : new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()) });
    }
    return out;
  }
}
// A small stand-in for the disk drive: files, sector reads and the status channel, but no code running inside the drive.
class Drive {
  constructor(img, dir, log) { Object.assign(this, { img, dir, log, files: new Map(), ch: new Map(), cmd: [], input: null, output: null, bus: null, wantsCode: false }); this.status(0); }
  status(code, t = 0, s = 0) { const two = n => String(n).padStart(2, '0'); this.ch.set(15, { data: [...`${two(code)},${{ 0: ' OK', 62: 'FILE NOT FOUND', 66: 'ILLEGAL TRACK OR SECTOR', 73: 'CBM DOS V2.6 1541' }[code]},${two(t)},${two(s)}\r`].map(c => c.charCodeAt(0)), pos: 0 }); }
  static text(b) { return String.fromCharCode(...b.map(c => c >= 0xC1 && c <= 0xDA ? c - 0x80 : c)); }
  open(sa, name) {
    if (sa === 15) { if (name.length) this.command(name); return; }
    if (!name.length) return;
    if (name[0] === 0x23) { this.ch.set(sa, { data: new Array(256).fill(0), pos: 0, buffer: true }); this.log('OPEN #'); return; }
    let n = name; const c = n.indexOf(0x3A); if (c >= 0) n = n.slice(c + 1); const comma = n.indexOf(0x2C), rest = comma >= 0 ? n.slice(comma) : []; if (comma >= 0) n = n.slice(0, comma);
    if (rest.some(v => v === 0x57)) { this.ch.set(sa, { data: [], pos: 0, sink: true }); this.status(0); return; }      // writing is accepted and dropped
    const hit = f => { for (let i = 0; i < n.length; i++) { if (n[i] === 0x2A) return true; if (n[i] !== 0x3F && n[i] !== f.name[i]) return false; } return f.name.length === n.length; };
    const f = this.dir.find(hit); this.log('OPEN ' + Drive.text(n) + (f ? '' : ' (finns inte)'));
    if (!f) { this.ch.delete(sa); this.status(62); } else { this.ch.set(sa, { data: f.data, pos: 0 }); this.status(0); }
  }
  close(sa) { if (sa !== 15) this.ch.delete(sa); }
  read(sa) {                                                   // [byte, was it the last one]
    const c = this.ch.get(sa); if (!c || !c.data.length) return [13, true];
    const b = c.data[c.pos++] ?? 13, end = c.pos >= c.data.length;
    if (sa === 15 && end) this.status(0); else if (c.buffer) c.pos &= 255;
    return [b, end];
  }
  write(sa, b) { if (sa === 15) { this.cmd.push(b); if (b === 13) this.flush(15); } }
  flush(sa) { if (sa === 15 && this.cmd.length) { const c = this.cmd; this.cmd = []; this.command(c); } }
  command(b) {
    const t = Drive.text(b).replace(/\r$/, ''), num = t.replace(/^(U1|UA|B-R|B-P)/, '').match(/\d+/g)?.map(Number) || [];
    if (/^M-[WE]/.test(t) || /^(U[3-9]|&)/.test(t)) { if (!this.wantsCode) this.log(t.slice(0, 3) + ' (kod i stationen)'); this.wantsCode = true; return; }
    this.log(t.replace(/[^ -~]/g, '.').slice(0, 24));
    if (/^(U1|UA|B-R)/.test(t)) {
      const [ch, , tr, se] = num, max = tr < 18 ? 21 : tr < 25 ? 19 : tr < 31 ? 18 : 17, c = this.ch.get(ch); if (!c) return;
      if (!(tr >= 1 && tr <= 40 && se < max)) return this.status(66, tr, se);
      let o = se; for (let i = 1; i < tr; i++) o += i < 18 ? 21 : i < 25 ? 19 : i < 31 ? 18 : 17;
      c.data = Array.from(this.img.subarray(o * 256, o * 256 + 256)); c.pos = 0; this.status(0);
    } else if (/^B-P/.test(t)) { const c = this.ch.get(num[0]); if (c) c.pos = num[1] & 255; }
    else if (/^(UI|UJ|U:|U9)/.test(t)) this.status(73);
    else this.status(0);
  }
}
if (typeof module !== 'undefined') module.exports = Emu;
