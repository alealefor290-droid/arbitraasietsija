// Vercel-palvelinfunktio: GET /api/news?home=..&away=..
// Ottelun tuoreet uutiset Google Newsin julkisesta RSS-syötteestä: yksi haku ottelusta ja
// yksi loukkaantumisista/pelikielloista. Loukkaantumisuutiset merkitään (injury: true).

const { toFinnish } = require('../lib/translate.js');
const KW = /injur|doubt|ruled out|sidelined|suspen|miss(es|ing)? |fitness|knock|hamstring|ankle|knee|concussion|day-to-day|out for|return|lineup|line-up|team news|loukkaan|poissa|pelikielto/i;

function decode(s) {
  return String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&').replace(/<[^>]+>/g, '').trim();
}
function parse(xml) {
  const out = [];
  for (const m of String(xml).matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const it = m[1], get = t => { const x = it.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)); return x ? decode(x[1]) : ''; };
    const src = it.match(/<source url="([^"]*)">([\s\S]*?)<\/source>/);
    let title = get('title');
    const source = src ? decode(src[2]) : '';
    if (source && title.endsWith(' - ' + source)) title = title.slice(0, -(source.length + 3));
    out.push({ title, url: get('link'), date: get('pubDate'), source });
  }
  return out;
}
async function rss(q, fi) {
  const u = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&` + (fi ? 'hl=fi&gl=FI&ceid=FI:fi' : 'hl=en-GB&gl=GB&ceid=GB:en');
  const r = await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 (arbitraasietsija)' }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(String(r.status));
  return parse(await r.text());
}
const clean = s => String(s || '').replace(/["()]/g, '').slice(0, 60);

module.exports = async (req, res) => {
  const q = req.query || {};
  const home = clean(q.home), away = clean(q.away);
  if (!home || !away) return res.status(400).json({ error: 'home ja away puuttuvat' });
  const errors = [];
  // Sarja tarkentaa hakua (esim. Liigan Pelicans ≠ NBA:n Pelicans); suomalaiset sarjat haetaan suomeksi
  const lg = String(q.lg || '').toLowerCase();
  const fi = lg === 'liiga' || lg === 'veikkausliiga';
  const ctx = { liiga: ' liiga', veikkausliiga: ' veikkausliiga', nhl: ' NHL', shl: ' SHL', nba: ' NBA' }[lg] || '';
  const [a, b] = await Promise.all([
    rss(`"${home}" "${away}" when:7d`, fi).catch(e => (errors.push('ottelu: ' + e.message), [])),
    rss(fi ? `("${home}" OR "${away}") (loukkaantui OR loukkaantuminen OR sivussa OR poissa OR kokoonpano OR pelikielto)${ctx} when:7d`
           : `("${home}" OR "${away}") (injury OR injured OR doubtful OR suspended OR "ruled out" OR "team news")${ctx} when:7d`, fi).catch(e => (errors.push('loukkaantumiset: ' + e.message), [])),
  ]);
  const seen = new Set(), items = [];
  for (const it of [...b, ...a]) {
    const k = it.title.toLowerCase().slice(0, 70);
    if (!it.title || seen.has(k)) continue;
    seen.add(k);
    items.push({ ...it, injury: KW.test(it.title) });
  }
  // Ensin uutiset, joissa mainitaan molemmat joukkueet (tämä ottelu), sitten loukkaantumiset, sitten tuoreus
  const key = n => n.toLowerCase().split(/\s+/).filter(w => w.length > 3 && !/^(city|united|town|club|real)$/.test(w))[0] || n.toLowerCase();
  const kh = key(home), ka = key(away);
  for (const it of items) { const t = it.title.toLowerCase(); it.match = t.includes(kh) && t.includes(ka); }
  items.sort((x, y) => (y.match - x.match) || (y.injury - x.injury) || (Date.parse(y.date) - Date.parse(x.date)));
  const top = items.slice(0, 14);
  if (q.lang !== 'orig') { const fi = await toFinnish(top.map(x => x.title)); top.forEach((x, i) => { if (fi[i] && fi[i] !== x.title) { x.orig = x.title; x.title = fi[i]; } }); }
  res.setHeader('Cache-Control', 's-maxage=900, stale-while-revalidate=1800');
  res.status(200).json({ home, away, count: items.length, errors, items: top });
};
module.exports.parse = parse;
