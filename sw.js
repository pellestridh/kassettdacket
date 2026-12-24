// Keeps every app file on the device. Your own games are stored separately (IndexedDB) and survive updates.
const CACHE = 'kassett-4139ccfd4d', FILES = ["./", "LICENSER.txt", "data.js", "emu.js", "games.js", "icon-180.png", "icon-512.png", "index.html", "manifest.webmanifest", "offline.js", "pixel.woff2", "qr.js", "text400.woff2", "text700.woff2"];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('kassett-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => { if (e.request.method === 'GET' && new URL(e.request.url).origin === location.origin) e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(r => r || fetch(e.request))); });
