// Vercel-palvelinfunktio: GET /api/veikkaus
// Veikkauksen pitkävetokertoimet sen julkisesta sisältörajapinnasta (sama, jolla veikkaus.fi
// näyttää kertoimet kirjautumattomalle kävijälle). Ei kirjautumista eikä avaimia.
// ?probe=1 palauttaa tiiviin näytteen rakenteesta.

const BASE = 'https://vedot-icasino.veikkaus.fi/api/openbet/content';
const Q = 'channel=I&lang=fi-FI';

async function getJson(url, ms = 15000) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (arbitraasietsija)' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}
function walk(node, path, out) {
  if (!node || typeof node !== 'object') return;
  const kids = node.children || node.drilldownTags || node.nodes || [];
  out.push({ id: node.id, name: node.name, level: node.level, code: node.code, path: path.join(' / '), kids: kids.length });
  for (const k of kids) walk(k, path.concat(node.name || ''), out);
}

module.exports = async (req, res) => {
  const q = req.query || {};
  if (q.probe) {
    const out = {};
    try {
      const tree = await getJson(`${BASE}/drilldown-tree?parent=2&${Q}`);
      out.treeTopKeys = Object.keys(tree);
      const root = tree.data || tree;
      const rootArr = Array.isArray(root) ? root : (root.drilldownTags || root.children || root.tree || [root]);
      out.rootSample = JSON.stringify(rootArr[0] || root).slice(0, 400);
      const flat = []; (Array.isArray(rootArr) ? rootArr : [rootArr]).forEach(n => walk(n, [], flat));
      out.nodeCount = flat.length;
      const rx = /^(liiga|nhl|shl|valioliiga|premier league|laliga|la liga|bundesliiga|bundesliga|serie a|ligue 1|mestarien liiga|eurooppa-liiga|nba|veikkausliiga|englanti, valioliiga|espanja, laliga|saksa, bundesliiga|italia, serie a|ranska, ligue 1)$/i;
      out.matches = flat.filter(n => rx.test(String(n.name || '').trim())).slice(0, 40);
      out.sports = flat.filter(n => n.level === 2).map(n => `${n.id}:${n.name}`).join(' | ');
    } catch (e) { out.treeError = e.message; }
    try {
      const ev = await getJson(`${BASE}/event-list?drilldownTagIds=${q.tag || 550}&eventSortsIncluded=MTCH&maxEventsPerDrilldownTagId=50&excludeExpiredMarkets=true&excludeEventsWithNoMarkets=true&excludeResultedEvents=true&${Q}`);
      const evs = (ev.data && ev.data.events) || [];
      out.events = evs.length;
      const ids = evs.slice(0, 3).map(e => e.id).join(',');
      for (const combi of String(q.combi || '55').split(',')) {
        const mk = await getJson(`${BASE}/event-list?eventIds=${ids}&eventSortsIncluded=MTCH&useMarketGroupCodeCombis=true&marketGroupCodeCombiId=${combi}&includeChildMarkets=true&${Q}`);
        const e0 = ((mk.data && mk.data.events) || [])[0] || {};
        out['combi' + combi] = { name: e0.name, sport: e0.category && e0.category.name, teams: (e0.teams || []).map(t => `${t.side}:${t.name}`),
          markets: (e0.markets || []).map(m => `${m.groupCode}|${m.name}|${m.handicapValue}|${(m.outcomes || []).map(o => `${o.subType}:${o.name}=${o.prices && o.prices[0] && o.prices[0].decimal}`).join(',')}`) };
      }
    } catch (e) { out.eventError = e.message; }
    return res.status(200).json(out);
  }
  res.status(200).json({ events: [], count: 0, errors: ['ei vielä käytössä'] });
};
