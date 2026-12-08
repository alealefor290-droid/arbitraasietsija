// Vercel-palvelinfunktio: GET /api/meme
// Hakee uudet Solana-tokenit DexScreeneristä, laskee jokaiselle ehdot ja tarkistaa
// markkinaehdot läpäisseet RugCheckillä. Ei avaimia. Sovellus kutsuu tätä, koska
// selain ei voi luotettavasti hakea näitä rajapintoja suoraan (CORS).
//
// Kyselyparametrit (kaikki valinnaisia, oletukset = meme/config.json):
//   watch=MINT,MINT,...   lisäksi tarkistettavat tokenit (sovelluksen seurantalista, max 90)
//   minLiq, minVol, minTx, minBuy, minCh, maxCh, maxAge, maxRug, minLp, social (1/0)

const DS = 'https://api.dexscreener.com';
const RC = 'https://api.rugcheck.xyz/v1';
const DEF = { minLiq: 15000, minVol: 20000, minTx: 150, minBuy: 0.55, minCh: 20, maxCh: 2000, maxAge: 24, maxRug: 40, minLp: 80, social: 1 };
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

async function getJson(url, ms = 8000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'arbitraasietsija/1.0' }, signal: ctl.signal });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

function socials(p) {
  const info = p.info || {}, o = {};
  for (const s of info.socials || []) {
    const t = String(s.type || '').toLowerCase();
    if ((t === 'twitter' || t === 'x') && !o.x) o.x = s.url;
    else if (t === 'telegram' && !o.telegram) o.telegram = s.url;
  }
  for (const w of info.websites || []) if (!o.web) o.web = w.url;
  return o;
}

function evaluate(p, f, now) {
  const tx = (p.txns || {}).h1 || {};
  const buys = tx.buys || 0, sells = tx.sells || 0, n = buys + sells;
  const ageMin = p.pairCreatedAt ? (now - p.pairCreatedAt) / 60000 : null;
  const liq = (p.liquidity || {}).usd || 0;
  const vol = (p.volume || {}).h1 || 0;
  const ch = (p.priceChange || {}).h1;
  const soc = socials(p);
  const checks = {
    age: ageMin !== null && ageMin <= f.maxAge * 60,
    liq: liq >= f.minLiq,
    vol: vol >= f.minVol && n >= f.minTx && (n ? buys / n : 0) >= f.minBuy,
    growth: ch != null && ch >= f.minCh && ch <= f.maxCh,
    social: !f.social || !!(soc.x || soc.telegram),
  };
  const bt = p.baseToken || {};
  return {
    mint: bt.address, symbol: bt.symbol || '?', name: bt.name || '', icon: (p.info || {}).imageUrl || null,
    url: p.url, dex: p.dexId, ageMin, liq, vol1h: vol, buys, sells,
    ch5m: (p.priceChange || {}).m5 ?? null, ch1h: ch ?? null, ch24h: (p.priceChange || {}).h24 ?? null,
    mcap: p.marketCap || p.fdv || null, price: p.priceUsd || null, socials: soc, checks,
    passMarket: Object.values(checks).every(Boolean),
  };
}

function rugEval(rep, f) {
  if (!rep) return { ok: false, score: null, lp: null, danger: [], warn: [], error: true };
  const danger = (rep.risks || []).filter(r => String(r.level).toLowerCase() === 'danger').map(r => r.name);
  const warn = (rep.risks || []).filter(r => String(r.level).toLowerCase() === 'warn').map(r => r.name);
  const score = rep.score_normalised ?? null, lp = rep.lpLockedPct ?? null;
  return { ok: score !== null && score <= f.maxRug && !danger.length && lp !== null && lp >= f.minLp, score, lp, danger, warn };
}

module.exports = async (req, res) => {
  const q = req.query || {};
  const f = { ...DEF };
  for (const k of Object.keys(DEF)) if (q[k] !== undefined && q[k] !== '' && !isNaN(+q[k])) f[k] = +q[k];
  const now = Date.now();
  const errors = [];

  // 1) Ehdokkaat: uusimmat profiilit, boostit ja takeoverit + sovelluksen seurantalista
  const fresh = new Set();
  const feeds = await Promise.allSettled(['/token-profiles/latest/v1', '/token-boosts/latest/v1', '/community-takeovers/latest/v1'].map(p => getJson(DS + p)));
  feeds.forEach((r, i) => {
    if (r.status === 'rejected') { errors.push(`feed${i}: ${r.reason && r.reason.message}`); return; }
    const arr = Array.isArray(r.value) ? r.value : r.value ? [r.value] : [];
    for (const it of arr) if (it.chainId === 'solana' && MINT.test(it.tokenAddress || '')) fresh.add(it.tokenAddress);
  });
  const watch = String(q.watch || '').split(',').filter(m => MINT.test(m)).slice(0, 90);
  const all = [...new Set([...fresh, ...watch])];

  // 2) Paridata 30 kpl / kutsu, rinnakkain
  const chunks = [];
  for (let i = 0; i < all.length; i += 30) chunks.push(all.slice(i, i + 30));
  const best = {};
  const pr = await Promise.allSettled(chunks.map(c => getJson(`${DS}/tokens/v1/solana/${c.join(',')}`)));
  pr.forEach((r, i) => {
    if (r.status === 'rejected') { errors.push(`pairs${i}: ${r.reason && r.reason.message}`); return; }
    for (const p of r.value || []) {
      const m = (p.baseToken || {}).address;
      if (!all.includes(m)) continue;
      const l = (p.liquidity || {}).usd || 0;
      if (!best[m] || l > ((best[m].liquidity || {}).usd || 0)) best[m] = p;
    }
  });
  const list = Object.values(best).map(p => evaluate(p, f, now)).filter(c => c.mint);

  // 3) RugCheck markkinaehdot läpäisseille (max 10 / kutsu)
  const toCheck = list.filter(c => c.passMarket).sort((a, b) => (b.ch1h || 0) - (a.ch1h || 0)).slice(0, 10);
  const rc = await Promise.allSettled(toCheck.map(c => getJson(`${RC}/tokens/${c.mint}/report/summary`, 6000)));
  toCheck.forEach((c, i) => { c.rug = rugEval(rc[i].status === 'fulfilled' ? rc[i].value : null, f); });
  for (const c of list) { c.pass = !!(c.passMarket && c.rug && c.rug.ok); c.isNew = fresh.has(c.mint); }

  list.sort((a, b) => (b.pass - a.pass) || (b.passMarket - a.passMarket) ||
    (Object.values(b.checks).filter(Boolean).length - Object.values(a.checks).filter(Boolean).length) || ((b.ch1h || 0) - (a.ch1h || 0)));

  res.setHeader('Cache-Control', 's-maxage=15, stale-while-revalidate=30');
  res.status(200).json({ updated: now, filters: f, count: list.length, fresh: fresh.size, errors, tokens: list });
};

module.exports.evaluate = evaluate;
module.exports.rugEval = rugEval;
