// Vercel-palvelinfunktio: GET /api/article?url=..&home=..&away=..
// Avaa uutisen sovelluksen sisällä: selvittää Google News -linkin oikean osoitteen, hakee
// artikkelin julkisen tekstin ja tekee siitä automaattisen tiivistelmän vedonlyönnin
// kannalta (loukkaantumiset, kokoonpanot, kunto, pelikiellot). Ei maksullista tekoälyä:
// tiivistelmä valitaan artikkelin omista lauseista pisteyttämällä.

const { toFinnish } = require('../lib/translate.js');
const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Mobile Safari/537.36';
const MAX = 1.5e6;

// Vedonlyönnin kannalta tärkeät sanat painoineen
const KW = [
  [/ruled out|out for the season|out for \d|will miss|misses|sidelined|season-ending|torn|fracture|surgery|loukkaantu|sivussa|poissa|pelikielto|leikkaus/i, 5],
  [/injur|doubt|doubtful|questionable|day-to-day|fitness test|knock|hamstring|ankle|knee|groin|calf|concussion|illness|sick|virus|suspen|red card|ban/i, 4],
  [/lineup|line-up|starting|starts in goal|goalie|goaltender|maalivahti|kokoonpano|avauskokoonpano|expected to start|will start|rotation|rested|rest day|back-to-back|travel/i, 3],
  [/return|back in training|available|fit again|cleared|palaa|pelikunnossa/i, 3],
  [/form|unbeaten|winless|losing streak|winning streak|straight (wins|losses)|putki|voittoputki|tappioputki|head-to-head|derby/i, 2],
  [/odds|favourite|favorite|underdog|predict|preview|kerroin|ennakko/i, 1],
];

function decodeEnt(s) {
  return String(s || '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;|&rsquo;|&lsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"').replace(/&ndash;|&mdash;/g, '–').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16))).replace(/&amp;/g, '&');
}

// Vain julkiset http(s)-osoitteet (ei sisäverkkoa)
function safe(u) {
  try {
    const x = new URL(u);
    if (!/^https?:$/.test(x.protocol)) return null;
    const h = x.hostname.toLowerCase();
    if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || /^[\d.]+$/.test(h) || h.includes(':') || h.startsWith('[')) return null;
    return x.toString();
  } catch { return null; }
}

async function get(url, opts = {}) {
  const r = await fetch(url, { redirect: 'follow', ...opts, headers: { 'user-agent': UA, 'accept-language': 'en-GB,en;q=0.9,fi;q=0.8', ...(opts.headers || {}) }, signal: AbortSignal.timeout(opts.ms || 8000) });
  if (!r.ok) throw new Error(String(r.status));
  const buf = await r.arrayBuffer();
  return { url: r.url, text: new TextDecoder('utf-8').decode(buf.byteLength > MAX ? buf.slice(0, MAX) : buf) };
}

// Google News -linkki -> oikea artikkelin osoite (sama julkinen kutsu, jota news.google.com itse käyttää)
async function resolveGoogle(u) {
  const m = u.match(/news\.google\.com\/(?:rss\/)?articles\/([^?/#]+)/);
  if (!m) return u;
  const id = m[1];
  const page = await get(`https://news.google.com/articles/${id}?hl=en-GB&gl=GB&ceid=GB:en`);
  const sg = (page.text.match(/data-n-a-sg="([^"]+)"/) || [])[1], ts = (page.text.match(/data-n-a-ts="([^"]+)"/) || [])[1];
  if (!sg || !ts) throw new Error('Google News -linkkiä ei saatu auki');
  const inner = JSON.stringify(['garturlreq', [['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, +ts, sg]);
  const body = 'f.req=' + encodeURIComponent(JSON.stringify([[['Fbv4je', inner, null, 'generic']]]));
  const r = await get('https://news.google.com/_/DotsSplashUi/data/batchexecute', { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' } });
  const hit = r.text.match(/\[\\"garturlres\\",\\"(https?:[^\\"]+)\\"/);
  if (!hit) throw new Error('Google News -linkkiä ei saatu auki');
  return hit[1].replace(/\\\\u003d/g, '=').replace(/\\\\u0026/g, '&');
}

function extract(html) {
  const meta = n => { const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${n}["'][^>]*content=["']([^"']*)["']`, 'i')) || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${n}["']`, 'i')); return m ? decodeEnt(m[1]).trim() : ''; };
  const title = meta('og:title') || decodeEnt((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim();
  const desc = meta('og:description') || meta('description');
  const image = meta('og:image');
  // Leipäteksti: <article>-alue jos löytyy, muuten koko sivu; skriptit, valikot ym. pois
  let body = (html.match(/<article[\s\S]*?<\/article>/i) || [html])[0];
  body = body.replace(/<(script|style|noscript|nav|footer|header|aside|form|figure|svg|button)[\s\S]*?<\/\1>/gi, ' ');
  const paras = [...body.matchAll(/<(p|li|h2)[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map(m => decodeEnt(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim())
    .filter(t => t.length > 50 && !/cookie|subscribe|newsletter|sign up|all rights reserved|advertisement|follow us|click here|javascript/i.test(t));
  return { title, desc, image, paras };
}

function summarize(paras, desc, home, away) {
  const teamW = [home, away].filter(Boolean).flatMap(n => n.toLowerCase().split(/\s+/).filter(w => w.length > 3 && !/^(city|united|town|club|real|helsinki|tampere)$/.test(w)));
  const sents = [];
  paras.slice(0, 60).forEach((p, pi) => (p.match(/[^.!?]+[.!?]+["')\]]?|[^.!?]+$/g) || []).forEach(s => {
    s = s.trim(); if (s.length < 40 || s.length > 400) return;
    let sc = 0; const tags = new Set();
    for (const [re, w] of KW) if (re.test(s)) { sc += w; if (w >= 4) tags.add('injury'); else if (w === 3) tags.add('lineup'); }
    const low = s.toLowerCase(); teamW.forEach(w => { if (low.includes(w)) sc += 1.5; });
    if (/\b\d+(\.\d+)?\b/.test(s)) sc += 0.5;
    if (/"[^"]{10,}"/.test(s)) sc += 0.5; // lainaus valmentajalta/pelaajalta
    sc += Math.max(0, 1.5 - pi * 0.15); // alkupää painottuu
    sents.push({ s, sc, pi, tags: [...tags] });
  }));
  const top = sents.filter(x => x.sc >= 2).sort((a, b) => b.sc - a.sc).slice(0, 5).sort((a, b) => a.pi - b.pi);
  const injury = sents.some(x => x.tags.includes('injury')), lineup = sents.some(x => x.tags.includes('lineup'));
  return { points: top.map(x => ({ text: x.s, tags: x.tags })), injury, lineup, fallback: !top.length && desc ? desc : '' };
}

module.exports = async (req, res) => {
  const q = req.query || {};
  let url = safe(String(q.url || ''));
  if (!url) return res.status(400).json({ error: 'virheellinen osoite' });
  const home = String(q.home || '').slice(0, 60), away = String(q.away || '').slice(0, 60);
  try {
    if (/news\.google\.com/.test(url)) url = safe(await resolveGoogle(url));
    if (!url) throw new Error('virheellinen osoite');
    const page = await get(url, { ms: 9000 });
    const ex = extract(page.text);
    const sum = summarize(ex.paras, ex.desc, home, away);
    // suomeksi: tiivistelmän lauseet, otsikko ja ingressi
    const fi = await toFinnish([ex.title, ex.desc, sum.fallback, ...sum.points.map(p => p.text)]);
    ex.title = fi[0]; ex.desc = fi[1]; sum.fallback = fi[2]; sum.points.forEach((p, i) => { p.orig = p.text; p.text = fi[3 + i]; });
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');
    res.status(200).json({ url: page.url, title: ex.title, desc: ex.desc, image: safe(ex.image) || '', words: ex.paras.join(' ').split(/\s+/).length, ...sum });
  } catch (e) {
    res.status(200).json({ url, error: e.message || 'haku epäonnistui' });
  }
};
module.exports.summarize = summarize;
module.exports.extract = extract;
