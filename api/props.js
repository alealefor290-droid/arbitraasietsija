// Vercel-palvelinfunktio: GET /api/props  (probe-vaihe)
const KB = 'https://eu-offering-api.kambicdn.com/offering/v2018';
const VK = 'https://vedot-icasino.veikkaus.fi/api/openbet/content';
const KQ = 'lang=en_GB&market=FI&client_id=2&channel_id=1';
const VQ = 'lang=fi';
async function getJson(url, ms = 15000) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (arbitraasietsija)' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}
module.exports = async (req, res) => {
  const q = req.query || {};
  const out = {};
  try {
    const path = String(q.path || 'football/england/premier_league/all');
    const lv = await getJson(`${KB}/ub/listView/${path}.json?${KQ}&useCombined=true`);
    const ev = (lv.events || []).map(r => r.event).filter(e => e.state === 'NOT_STARTED')[+q.i || 0];
    out.kEvent = ev && { id: ev.id, name: ev.name, start: ev.start };
    if (ev) {
      const d = await getJson(`${KB}/ub/betoffer/event/${ev.id}.json?${KQ}&includeParticipants=true`);
      const crit = {};
      for (const bo of d.betOffers || []) {
        const k = `${(bo.criterion || {}).englishLabel} | ${(bo.betOfferType || {}).englishName}`;
        if (!crit[k]) crit[k] = { n: 0, ex: (bo.outcomes || []).slice(0, 3).map(o => ({ l: o.englishLabel || o.label, t: o.type, line: o.line, odds: o.odds, p: o.participant, st: o.status })) };
        crit[k].n++;
      }
      out.kTotal = (d.betOffers || []).length; out.kCrit = crit;
    }
  } catch (e) { out.kErr = e.message; }
  if (q.vid) try {
    const d = await getJson(`${VK}/event-list?eventIds=${String(q.vid).replace(/\D/g, '')}&eventSortsIncluded=MTCH&useMarketGroupCodeCombis=true&marketGroupCodeCombiId=1&includeChildMarkets=true&${VQ}`, 20000);
    const g = {};
    for (const e of (d.data && d.data.events) || []) for (const m of e.markets || []) {
      const k = m.groupCode;
      if (!g[k]) g[k] = { n: 0, name: m.name, hv: m.handicapValue, ex: (m.outcomes || []).slice(0, 3).map(o => ({ n: o.name, st: o.subType, t: o.type, p: (o.prices || []).map(p => p.decimal + p.priceType).join('/'), hv: o.handicapValue })) };
      g[k].n++;
    }
    out.vGroups = g;
  } catch (e) { out.vErr = e.message; }
  if (q.txt) return res.status(200).send(JSON.stringify(out, null, 0).replace(/\},"/g, '},\n"'));
  res.status(200).json(out);
};
