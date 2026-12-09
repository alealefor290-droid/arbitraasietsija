// Arbitraasietsijän service worker: sovelluksen runko välimuistiin, jotta se aukeaa nopeasti ja ilman verkkoa.
// Kertoimet (The Odds API) haetaan aina verkosta eikä niitä koskaan välimuisteta.
const CACHE = 'arbit-v81';
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/lib/oddsmerge.js', '/lib/engine.js', '/lib/paperstats.js', '/stats/backtest.json', '/icons/icon-192-v3.png', '/icons/icon-512-v3.png', '/icons/apple-touch-icon-v3.png', '/vendor/fonts/dmsans.woff', '/vendor/fonts/anton.woff', '/vendor/fonts/anonymouspro-bold.woff', '/vendor/fonts/inter-regular.woff', '/vendor/fonts/inter-semibold.woff', '/vendor/fonts/inter-bold.woff'];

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

// Ilmoitushistoria IndexedDB:hen, jotta sovelluksen kellosta näkee jokaisen ilmoituksen
function notifDb() { return new Promise((ok, no) => { const r = indexedDB.open('arbit-notifs', 1); r.onupgradeneeded = () => r.result.createObjectStore('n', { keyPath: 'id', autoIncrement: true }); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); }); }
async function saveNotif(d) {
  try {
    const db = await notifDb();
    await new Promise(ok => { const tx = db.transaction('n', 'readwrite'); tx.objectStore('n').add({ t: Date.now(), title: d.title || '', body: d.body || '', url: d.url || '/', open: d.open || null, tag: d.tag || '' }); tx.oncomplete = ok; tx.onerror = ok; });
    const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }); cs.forEach(c => c.postMessage({ notif: true }));
  } catch (e) {}
}

// Ilmoitukset puhelimeen (lähettäjä: GitHub Actions -haku, python/webpush.py)
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (er) { d = { title: 'Arbitraasietsijä', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(saveNotif(d).then(() => self.registration.showNotification(d.title || 'Arbitraasietsijä', {
    body: d.body || '', icon: '/icons/icon-192-v3.png', badge: '/icons/icon-192-v3.png',
    tag: d.tag, renotify: !!d.tag, data: { url: d.url || '/', open: d.open || null }
  })));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const data = e.notification.data || {}, url = data.url || '/';
  // Ulkoinen linkki (esim. meemikolikon DexScreener-sivu) avataan suoraan
  if (/^https?:/.test(url) && new URL(url).origin !== location.origin) { e.waitUntil(self.clients.openWindow(url)); return; }
  // Sovellus auki -> siirrytään oikeaan näkymään ja avataan kohde; muuten avataan uusi ikkuna samaan paikkaan
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => {
    const w = ws.find(x => 'focus' in x);
    if (w) { w.postMessage({ nav: url, open: data.open }); return w.focus(); }
    const [path, hash] = url.split('#');
    return self.clients.openWindow(path + (data.open ? '?open=' + encodeURIComponent(JSON.stringify(data.open)) : '') + (hash ? '#' + hash : ''));
  }));
});
