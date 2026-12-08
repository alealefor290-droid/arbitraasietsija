// Arbitraasietsijän service worker: sovelluksen runko välimuistiin, jotta se aukeaa nopeasti ja ilman verkkoa.
// Kertoimet (The Odds API) haetaan aina verkosta eikä niitä koskaan välimuisteta.
const CACHE = 'arbit-v26';
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/lib/oddsmerge.js', '/icons/icon-192-v2.png', '/icons/icon-512-v2.png', '/icons/apple-touch-icon-v2.png', '/vendor/rubik/rubik.css', '/vendor/rubik/rubik-latin-400-normal.woff2', '/vendor/rubik/rubik-latin-500-normal.woff2', '/vendor/rubik/rubik-latin-600-normal.woff2', '/vendor/rubik/rubik-latin-700-normal.woff2', '/vendor/rubik/rubik-latin-800-normal.woff2'];

self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });

// Verkko ensin, välimuisti varalla. Vain oman sivuston tiedostot.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || u.pathname.startsWith('/api/')) return;  // data aina verkosta
  e.respondWith(
    fetch(e.request)
      .then(r => { if (r.ok) { const c = r.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); } return r; })
      .catch(() => caches.match(e.request).then(r => r || caches.match('/index.html')))
  );
});

// Ilmoitukset puhelimeen (lähettäjä: GitHub Actions -haku, python/webpush.py)
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (er) { d = { title: 'Arbitraasietsijä', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Arbitraasietsijä', {
    body: d.body || '', icon: '/icons/icon-192-v2.png', badge: '/icons/icon-192-v2.png',
    tag: d.tag, renotify: !!d.tag, data: { url: d.url || '/' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  // Ulkoinen linkki (esim. meemikolikon DexScreener-sivu) avataan suoraan
  if (/^https?:/.test(url) && new URL(url).origin !== location.origin) { e.waitUntil(self.clients.openWindow(url)); return; }
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => {
    for (const w of ws) if ('focus' in w) return w.focus();
    return self.clients.openWindow(url);
  }));
});
