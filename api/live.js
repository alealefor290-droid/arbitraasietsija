// Vercel-palvelinfunktio: GET /api/live  (probe-vaihe)
const KB = 'https://eu-offering-api.kambicdn.com/offering/v2018';
const KQ = 'lang=en_GB&market=FI&client_id=2&channel_id=1';
async function getJson(url, ms = 10000) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (arbitraasietsija)' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}
module.exports = async (req, res) => {
  const out = {};
  try { const d = await getJson(`${KB}/ub/event/live/open.json?${KQ}`); out.kKeys = Object.keys(d); out.kN = (d.liveEvents || []).length;
    out.kSample = (d.liveEvents || []).filter(x => /hockey|football|basket/i.test(JSON.stringify(x.event && x.event.sport))).slice(0, 2); } catch (e) { out.kErr = e.message; }
  try { const d = await getJson('https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard'); const e = (d.events || [])[0];
    out.espnN = (d.events || []).length; out.espnSample = e && { name: e.name, date: e.date, status: e.status, comp: e.competitions && e.competitions[0] && e.competitions[0].competitors.map(c => ({ ha: c.homeAway, name: c.team && c.team.displayName, score: c.score })) }; } catch (e) { out.espnErr = e.message; }
  res.status(200).json(out);
};
