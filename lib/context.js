// Vercel-palvelinfunktio: GET /api/context?path=soccer/eng.1&home=..&away=..&start=ISO
// Ottelun lisätiedot ilmaisista lähteistä (ei avaimia):
//  - Kokoonpanot (ESPN, n. tunti ennen ottelua): puuttuuko joukkueen maalintekijä avauksesta
//  - Sää ottelupaikalla (Open-Meteo): kova tuuli tai sade vähentää maaleja
const cache = {};
async function get(url, ms = 12000) {
  const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (arbitraasietsija)', accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}
async function memo(key, ttl, fn) { const c = cache[key]; if (c && Date.now() - c.t < ttl) return c.v; const v = await fn(); cache[key] = { t: Date.now(), v }; return v; }
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\b(fc|cf|afc|sc|ac|club|de|the)\b/g, ' ').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 2);
const sim = (a, b) => { const A = norm(a), B = new Set(norm(b)); return A.length && B.size ? A.filter(w => B.has(w) || [...B].some(x => x.startsWith(w) || w.startsWith(x))).length / Math.min(A.length, B.size) : 0; };
const day = t => new Date(t).toISOString().slice(0, 10).replace(/-/g, '');

module.exports = async (req, res) => {
  const q = req.query || {};
  const path = String(q.path || ''), start = Date.parse(q.start || '');
  if (!/^(soccer|football|hockey|basketball)\/[a-z0-9._-]+$/.test(path) || !isFinite(start)) return res.status(400).json({ error: 'parametrit' });
  const out = { lineups: null, weather: null };
  try {
    // 1) ottelu ESPN:n otteluohjelmasta
    let ev = null;
    for (const d of [day(start), day(start - 864e5), day(start + 864e5)]) {
      const sb = await memo(`sb-${path}-${d}`, 10 * 60e3, () => get(`https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard?dates=${d}&limit=100`)).catch(() => ({}));
      ev = (sb.events || []).find(e => {
        const cs = ((e.competitions || [])[0] || {}).competitors || [];
        const h = cs.find(c => c.homeAway === 'home'), a = cs.find(c => c.homeAway === 'away');
        return h && a && sim(q.home, h.team.displayName) >= 0.5 && sim(q.away, a.team.displayName) >= 0.5;
      });
      if (ev) break;
    }
    if (!ev) return res.status(200).json({ ...out, note: 'ottelua ei löytynyt' });
    const comp = ev.competitions[0];

    // 2) kokoonpanot + sarjan maalintekijät (vain jalkapallo)
    if (path.startsWith('soccer/')) {
      const [sum, st] = await Promise.all([
        get(`https://site.api.espn.com/apis/site/v2/sports/${path}/summary?event=${ev.id}`).catch(() => ({})),
        memo(`st-${path}`, 6 * 3600e3, () => get(`https://site.api.espn.com/apis/site/v2/sports/${path}/statistics`)).catch(() => ({})),
      ]);
      const goals = ((st.stats || []).find(x => x.name === 'goalsLeaders') || {}).leaders || [];
      const lineups = {};
      for (const r of sum.rosters || []) {
        const side = r.homeAway === 'home' ? 'home' : 'away';
        const ros = r.roster || [], starters = ros.filter(p => p.starter);
        if (starters.length < 11) { lineups[side] = { published: false }; continue; }
        const inSquad = new Map(ros.map(p => [String((p.athlete || {}).id), p.starter]));
        const tName = (r.team || {}).displayName;
        const missing = [];
        for (const l of goals) {
          const a = l.athlete || {}, g = l.value || 0; if (g < 3) continue;
          const id = String(a.id), team = (a.team || {}).displayName || (l.team || {}).displayName;
          if (inSquad.has(id)) { if (!inSquad.get(id)) missing.push({ name: a.displayName, goals: g, status: 'penkillä' }); }
          else if (team && sim(team, tName) >= 0.5) missing.push({ name: a.displayName, goals: g, status: 'ei kokoonpanossa' });
        }
        lineups[side] = { published: true, missing };
      }
      out.lineups = Object.keys(lineups).length ? lineups : null;
    }

    // 3) sää ulkolajeille
    const city = ((comp.venue || {}).address || {}).city, indoor = (comp.venue || {}).indoor;
    if (city && !indoor && /^(soccer|football)\//.test(path) && start - Date.now() < 6 * 864e5) {
      const geo = await memo(`geo-${city}`, 30 * 864e5, () => get(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1`)).catch(() => ({}));
      const g = (geo.results || [])[0];
      if (g) {
        const w = await get(`https://api.open-meteo.com/v1/forecast?latitude=${g.latitude}&longitude=${g.longitude}&hourly=temperature_2m,precipitation,wind_speed_10m&wind_speed_unit=ms&timezone=UTC&forecast_days=7`).catch(() => null);
        const H = w && w.hourly;
        if (H) {
          const iso = new Date(start).toISOString().slice(0, 13);
          const i = H.time.findIndex(t => t.startsWith(iso));
          if (i >= 0) {
            const rain = (H.precipitation[i] || 0) + (H.precipitation[i + 1] || 0);
            out.weather = { city, temp: Math.round(H.temperature_2m[i]), wind: Math.round(H.wind_speed_10m[i]), rain: Math.round(rain * 10) / 10, rough: H.wind_speed_10m[i] >= 10 || rain >= 4 };
          }
        }
      }
    }
  } catch (e) { out.error = e.message; }
  res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=3600');
  res.status(200).json(out);
};
