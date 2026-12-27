const ios = /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const home = navigator.standalone === true || matchMedia('(display-mode:standalone)').matches;
const guide = document.getElementById('guide'), here = location.origin + location.pathname.replace(/index\.html$/, '');
const SHARE = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 9H5v12h14V9h-3M12 15V2M8 6l4-4 4 4"/></svg>', PLUS = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M12 8v8M8 12h8"/></svg>';
let offlineReady = false;
function show(html, on = {}) {
  guide.innerHTML = '<div class="in">' + html + '</div>';
  for (const id in on) document.getElementById(id).onclick = on[id];
  if (!guide.open) guide.showModal(); guide.scrollTop = 0;
}
const close = () => guide.close();

// Computer: shown after the travel file has been saved
window.moveGuide = (games, states) => {
  const q = qrcode(0, 'M'); q.addData(here); q.make();
  show(`<h2 id="g-t">Till telefonen</h2><p><b>Reselada.zip</b> är sparad med ${games} spel${states ? ` och ${states} sparade lägen` : ''}.</p>
  <div class="two"><ol><li><span>Skicka filen till telefonen med AirDrop, eller lägg den i iCloud Drive.</span></li><li><span>Rikta telefonens kamera mot koden och öppna länken.</span></li><li><span>Följ stegen på telefonen.</span></li></ol>
  <div class="qr">${q.createSvgTag({ cellSize: 4, margin: 8, scalable: true })}<p>${here}</p></div></div><button class="big" id="g-ok">Klart</button>`, { 'g-ok': close });
};
// iPhone, in Safari: only one thing to do here
function installGuide() {
  show(`<h2 id="g-t">Installera</h2><ol><li><span>Tryck på Dela ${SHARE} i Safari. Syns den inte, tryck först på •••.</span></li><li><span>Välj <b>Lägg till på hemskärmen</b> ${PLUS} och sedan <b>Lägg till</b>.</span></li><li><span>Öppna <b>Kassettdäck</b> från hemskärmen.</span></li></ol><button class="alt" id="g-skip">Fortsätt i Safari ändå</button>`, { 'g-skip': close });
}
// iPhone, opened from the home screen for the first time
function loadGuide(note = '') {
  show(`<h2 id="g-t">Hämta dina spel</h2>${note ? `<p><b>${note}</b></p>` : ''}<p>Välj filen <b>Reselada.zip</b>. Den ligger oftast i Hämtade filer eller iCloud Drive.</p><button class="big" id="g-pick">Välj Reselada.zip</button><button class="alt" id="g-skip">Hoppa över</button>`,
    { 'g-pick': () => document.getElementById('files').click(), 'g-skip': () => { try { localStorage.setItem('guide', 'done'); } catch {} close(); } });
}
function doneGuide(d) {
  try { localStorage.setItem('guide', 'done'); } catch {}
  show(`<h2 id="g-t">Klart!</h2><p>${d.count} spel${d.states ? ` och ${d.states} sparade lägen` : ''} finns nu i telefonen.</p><p id="g-off">${offlineReady ? 'Allt fungerar utan nät.' : 'Vänta en stund, appen sparas för användning utan nät…'}</p><button class="big" id="g-ok">Börja spela</button>`, { 'g-ok': close });
}
addEventListener('kassett-added', e => { if (!home || !guide.open) return; e.detail.count ? doneGuide(e.detail) : loadGuide('Filen innehöll inga spel. Försök igen.'); });
addEventListener('load', () => setTimeout(() => {
  let seen; try { seen = localStorage.getItem('guide'); } catch {}
  if (ios && !home) installGuide(); else if (home && matchMedia('(pointer:coarse)').matches && !seen && !window.kassett.own().length) loadGuide();
}, 400));

// Registers the service worker and tells the player when the app works without a network.
(async () => {
  const el = document.getElementById('off'), set = t => { el.textContent = t; };
  try {
    if (!('serviceWorker' in navigator)) throw 0;
    await navigator.serviceWorker.register('sw.js'); await navigator.serviceWorker.ready;
    try { await navigator.storage.persist(); } catch {}
    offlineReady = true; const g = document.getElementById('g-off'); if (g) g.textContent = 'Allt fungerar utan nät.';
    set(ios && !home ? 'Öppna appen från hemskärmen för att spela utan nät.' : 'Klar att spela offline.');
  } catch { set('Offline fungerar inte här. Öppna appen från en https-adress.'); }
})();

// "Reselåda": own games, their joystick choice and save states in one zip, to move to another device of yours
{
  const crcT = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ n >>> 1 : n >>> 1; return n; });
  const crc = b => { let c = ~0; for (const v of b) c = crcT[(c ^ v) & 255] ^ c >>> 8; return ~c >>> 0; };
  async function zip(files) {
    const out = [], dir = []; let at = 0, dl = 0;
    for (const f of files) {
      const name = new TextEncoder().encode(f.name), z = new Uint8Array(await new Response(new Blob([f.data]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
      const h = new DataView(new ArrayBuffer(30)), c = new DataView(new ArrayBuffer(46));
      h.setUint32(0, 0x04034b50, true); c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true);
      for (const [v, o] of [[h, 4], [c, 6]]) { v.setUint16(o, 20, true); v.setUint16(o + 2, 0x800, true); v.setUint16(o + 4, 8, true); v.setUint16(o + 8, 0x21, true); v.setUint32(o + 10, crc(f.data), true); v.setUint32(o + 14, z.length, true); v.setUint32(o + 18, f.data.length, true); v.setUint16(o + 22, name.length, true); }
      c.setUint32(42, at, true); out.push(h.buffer, name, z); dir.push(c.buffer, name); at += 30 + name.length + z.length; dl += 46 + name.length;
    }
    const e = new DataView(new ArrayBuffer(22)); e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, dl, true); e.setUint32(16, at, true);
    return new Blob([...out, ...dir, e.buffer], { type: 'application/zip' });
  }
  const b = document.getElementById('box'), K = window.kassett; b.hidden = false;
  b.onclick = async () => {
    const own = K.own(); if (!own.length) return K.fail('Lägg till egna spel först.');
    b.disabled = true; b.textContent = 'Packar…';
    try {
      const info = { v: 1, joy: {}, states: [] }, files = own.map(g => { if (g.joy) info.joy[g.id] = g.joy; return { name: g.file, data: g.data }; });
      for (const g of [...own, ...K.builtin]) { const s = await K.state(g.id); if (s) { const file = `lage-${info.states.length}.state`; info.states.push({ id: g.id, ver: s.ver, m: s.m, cart: s.cart, file }); files.push({ name: file, data: s.d }); } }
      files.push({ name: 'reselada.json', data: new TextEncoder().encode(JSON.stringify(info)) });
      const a = document.createElement('a'); a.href = URL.createObjectURL(await zip(files)); a.download = 'Reselada.zip'; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      window.moveGuide(own.length, info.states.length);
    } catch (e) { K.fail('Reselådan kunde inte skapas: ' + e.message); }
    b.disabled = false; b.textContent = 'Flytta till telefonen';
  };
}
