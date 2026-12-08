// Vercel-palvelinfunktio: GET /api/matchbook
// Matchbook-vedonvälityspörssin julkinen API (ei avainta, ei kirjautumista).
// Pörssin kertoimet ovat terävä vertailukohta arvovedoille (n. 2 % komissio).
// Palauttaa ottelut The Odds API -muodossa (bookmaker key "matchbook").
//
// Kyselyparametrit: hours=72, probe=1

const BASE = 'https://api.matchbook.com/edge/rest';
// Matchbookin lajitunnus -> [sport_key, otsikko]
const SPORTS = {
  15: ['soccer', 'Jalkapallo'], 6: ['icehockey', 'Jääkiekko'], 4: ['basketball', 'Koripallo'],
  9: ['tennis', 'Tennis'], 1: ['americanfootball', 'Amerikkalainen jalkapallo'], 3: ['baseball', 'Baseball'],
  1326054153540017: ['handball', 'Käsipallo'],
};
const MIN_AMOUNT = 5;

async function getJson(url, ms = 15000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (arbitraasietsija)' }, signal: ctl.signal });
    if (!r.ok) throw new Error(`${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

const low = s => String(s || '').toLowerCase().trim();
function back(r) {
  const p = (r.prices || []).filter(x => x.side === 'back' && (x['available-amount'] || 0) >= MIN_AMOUNT);
  if (!p.length) return null;
  const o = Math.max(...p.map(x => x['decimal-odds'] || x.odds));
  return o > 1.01 ? Math.round(o * 1000) / 1000 : null;
}
function teams(name) {
  const at = name.split(' at ');
  if (at.length === 2) return [at[1].trim(), at[0].trim()];     // "Vieras at Koti"
  const vs = name.split(/ vs\.? | v /);
  return vs.length === 2 ? [vs[0].trim(), vs[1].trim()] : null;
}
const sane = os => { const s = os.reduce((t, o) => t + 1 / o.price, 0); return s > 0.98 && s < 1.08; };

module.exports = async (req, res) => {
  const q = req.query || {};
  const hours = Math.min(240, Math.max(1, +q.hours || 72));
  const now = Math.floor(Date.now() / 1000);
  const errors = [], raw = [];
  await Promise.all(Object.keys(SPORTS).map(async sid => {
    for (let off = 0; off < 1000; off += 200) {
      try {
        const d = await getJson(`${BASE}/events?sport-ids=${sid}&states=open&after=${now - 600}&before=${now + hours * 3600}` +
          `&include-prices=true&price-depth=1&odds-type=DECIMAL&exchange-type=back-lay&per-page=200&offset=${off}`);
        for (const e of d.events || []) raw.push({ ...e, _sid: sid });
        if ((d.events || []).length < 200) break;
      } catch (e) { errors.push(`${SPORTS[sid][1]}: ${e.message}`); break; }
    }
  }));
  if (q.probe) return res.status(200).json({ scanned: raw.length, sample: raw[0], errors });

  const nowIso = new Date().toISOString();
  const events = [];
  for (const e of raw) {
    const tm = teams(e.name || '');
    if (!tm) continue;
    const [home, away] = tm, [sk, title] = SPORTS[e._sid];
    const soccer = sk === 'soccer';
    const markets = [];
    for (const m of e.markets || []) {
      if (m.status !== 'open') continue;
      const rs = (m.runners || []).filter(r => !r.withdrawn);
      const mt = m['market-type'];
      const named = rs.map(r => {
        const n = low(r.name), price = back(r);
        const name = n === 'draw' || n === 'the draw' ? 'Draw' : n === low(home) ? home : n === low(away) ? away : null;
        return name && price ? { name, price } : null;
      });
      if (mt === 'one_x_two' && rs.length === 3 && named.every(Boolean) && sane(named)) {
        // jalkapallossa 1X2 = varsinainen peliaika; jääkiekossa "Excluding OT" = 60 min
        const key = soccer ? 'h2h' : 'h2h_3_way';
        if (!markets.some(x => x.key === key)) markets.push({ key, outcomes: named });
      } else if (mt === 'money_line' && !soccer && rs.length === 2 && named.every(Boolean) && sane(named)) {
        if (!markets.some(x => x.key === 'h2h')) markets.push({ key: 'h2h', outcomes: named });
      } else if (mt === 'total' && soccer && rs.length === 2) {
        const os = rs.map(r => {
          const mm = /^(over|under)\s+([\d.]+)/i.exec(r.name || ''), price = back(r);
          return mm && price ? { name: mm[1][0].toUpperCase() + mm[1].slice(1).toLowerCase(), price, point: +mm[2] } : null;
        });
        if (os.every(Boolean) && os[0].point === os[1].point && sane(os)) {
          if (!markets.some(x => x.key === 'totals' && x.outcomes[0].point === os[0].point)) markets.push({ key: 'totals', outcomes: os });
        }
      }
    }
    if (!markets.length) continue;
    events.push({
      id: `mbk_${e.id}`, sport_key: sk, sport_title: title, commence_time: e.start, home_team: home, away_team: away,
      bookmakers: [{ key: 'matchbook', title: 'Matchbook', last_update: nowIso, markets }],
    });
  }
  res.setHeader('Cache-Control', 's-maxage=90, stale-while-revalidate=1800');
  res.status(200).json({ updated: Date.now(), count: events.length, scanned: raw.length, errors: errors.slice(0, 10), events });
};
