// Worte: Offline-Betrieb. Online wird immer die neueste Datei geladen, offline die zuletzt gespeicherte.
const C = 'worte-cache';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.origin === location.origin) {
    if (u.searchParams.has('v')) return; // Versionsprüfung der App: immer direkt ans Netz
    const key = r.mode === 'navigate' ? self.registration.scope : r.url.split('?')[0];
    e.respondWith(
      fetch(r).then((res) => {
        if (res.ok) { const cp = res.clone(); caches.open(C).then((c) => c.put(key, cp)); }
        return res;
      }).catch(() => caches.match(key).then((m) => m || caches.match(self.registration.scope)))
    );
  } else if (/^fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)) {
    e.respondWith(caches.open(C).then((c) => c.match(r).then((m) => {
      const net = fetch(r).then((res) => { c.put(r, res.clone()); return res; }).catch(() => m);
      return m || net;
    })));
  }
});
