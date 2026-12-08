// Vercel-palvelinfunktio: GET /api/model (rakenteen tarkistus)
async function get(url, ms = 20000, text = false) {
  const r = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (arbitraasietsija)', accept: text ? 'text/csv,*/*' : 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return text ? r.text() : r.json();
}
const brief = (o, d = 0) => { if (Array.isArray(o)) return [o.length, o.length ? brief(o[0], d + 1) : null]; if (o && typeof o === 'object') { if (d > 3) return '{…}'; const r = {}; for (const [k, v] of Object.entries(o).slice(0, 40)) r[k] = brief(v, d + 1); return r; } return o; };
module.exports = async (req, res) => {
  const q = req.query || {}, out = {};
  const T = async (k, f) => { try { out[k] = await f(); } catch (e) { out[k] = 'ERR ' + e.message; } };
  if (q.probe === 'nhl') await Promise.all([
    T('club', async () => brief(await get('https://api-web.nhle.com/v1/club-stats/TOR/now'))),
    T('standings', async () => brief(await get('https://api-web.nhle.com/v1/standings/now'))),
    T('schedule', async () => brief(await get('https://api-web.nhle.com/v1/schedule/now'))),
    T('inj', async () => brief(await get('https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/injuries'))),
  ]);
  if (q.probe === 'fd') await Promise.all([
    T('e0', async () => (await get('https://www.football-data.co.uk/mmz4281/2627/E0.csv', 20000, true)).split('\n').slice(0, 3)),
    T('fixtures', async () => (await get('https://www.football-data.co.uk/fixtures.csv', 20000, true)).split('\n').slice(0, 3)),
  ]);
  if (q.probe === 'liiga') await T('players', async () => brief(await get('https://liiga.fi/api/v2/players/stats/summed/2027/2027/runkosarja/true?dataType=basicStats')));
  res.status(200).json(out);
};
