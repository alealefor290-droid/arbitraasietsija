// Vercel-palvelinfunktio: POST /api/explain
// Tekoälyanalyysi yhdelle vedolle: Claude (Anthropic API) hakee verkosta ottelun uutiset,
// loukkaantumiset ja kokoonpanot ja arvioi, onko kerroinero aito arvo vai selittyykö se
// tiedolla, jota kerroin ei vielä huomioi. Vaatii Vercelin ympäristömuuttujan ANTHROPIC_API_KEY.
// Jos EXPLAIN_TOKEN on asetettu, pyynnössä pitää olla sama arvo otsakkeessa x-arbit-token
// (estää muita kuluttamasta API-krediittejäsi julkisen osoitteen kautta).

const MODEL = process.env.EXPLAIN_MODEL || 'claude-sonnet-5-5';

const SYSTEM = `Olet vedonlyöntianalyytikko. Käyttäjä on löytänyt arvovedon: vedonvälittäjän kerroin on parempi kuin terävien markkinoiden (Pinnacle, pörssit, Polymarket/Kalshi) katteeton "oikea" hinta.
Tehtäväsi: hae verkosta ottelun tuoreimmat tiedot (loukkaantumiset, pelikiellot, vahvistetut tai odotetut kokoonpanot, rotaatio, ottelutiheys, motivaatio, sää jos merkityksellinen) ja arvioi, onko kerroinero todennäköisesti aito arvo vai selittyykö se tiedolla, jota tämä yksittäinen vedonvälittäjä ei ole vielä huomioinut (silloin veto ei ole arvoveto) tai jota terävä markkina on jo hinnoitellut.
Vastaa suomeksi, tiiviisti (enintään noin 220 sanaa), tässä muodossa:
**Arvio:** yksi lause: "Vaikuttaa aidolta arvolta", "Epävarma" tai "Kerroinero selittyy todennäköisesti" + syy.
**Keskeiset tiedot:** 2–5 lyhyttä luetelmakohtaa faktoista, jotka löysit (päivämäärät mukaan, jos tiedossa).
**Riskit:** 1–3 luetelmakohtaa.
Älä keksi tietoja. Jos et löydä tuoretta tietoa, sano se. Älä lupaa voittoa äläkä anna sijoitusneuvoja; tämä on analyysi, ei suositus.`;

async function callClaude(key, messages) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: 1600, system: SYSTEM, messages,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }] }),
    signal: AbortSignal.timeout(55000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || `HTTP ${r.status}`);
  return j;
}

module.exports = async (req, res) => {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(501).json({ error: 'not_configured', message: 'ANTHROPIC_API_KEY puuttuu Vercelin asetuksista.' });
  if (process.env.EXPLAIN_TOKEN && req.headers['x-arbit-token'] !== process.env.EXPLAIN_TOKEN)
    return res.status(401).json({ error: 'token', message: 'Analyysin tunnus puuttuu tai on väärä (Asetukset → Tekoälyanalyysi).' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST' });
  const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const v = b.bet || {};
  if (!v.event || !v.outcome) return res.status(400).json({ error: 'bet puuttuu' });
  const s = x => String(x ?? '').slice(0, 300);
  const news = (b.news || []).slice(0, 10).map(n => `- ${s(n.title)} (${s(n.source)}, ${s(n.date)})`).join('\n');
  const prompt = `Ottelu: ${s(v.event)} (${s(v.sport)}), alkaa ${s(v.start)} UTC.
Veto: ${s(v.market)} – ${s(v.outcome)} @ ${s(v.title)} kerroin ${s(v.raw)}.
Oikea kerroin ${s(v.fair)} (todennäköisyys ${s(v.p)} %), viite: ${s(v.ref)}. Odotettu tuotto +${s(v.ev)} %.
Muiden vedonvälittäjien kertoimet samaan lopputulokseen: ${s((v.others || []).map(o => `${o.title} ${o.raw}`).join(', '))}.
${news ? `Tuoreita otsikoita (Google News):\n${news}\n` : ''}Hae ja analysoi.`;
  try {
    let messages = [{ role: 'user', content: prompt }], j, turns = 0;
    do {
      j = await callClaude(key, messages);
      if (j.stop_reason === 'pause_turn') messages = [...messages, { role: 'assistant', content: j.content }];
    } while (j.stop_reason === 'pause_turn' && ++turns < 3);
    const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
    const sources = [];
    for (const c of j.content || []) for (const ci of c.citations || []) if (ci.url && !sources.some(x => x.url === ci.url)) sources.push({ url: ci.url, title: ci.title });
    const searches = (j.usage && j.usage.server_tool_use && j.usage.server_tool_use.web_search_requests) || 0;
    res.status(200).json({ text, sources: sources.slice(0, 8), model: MODEL, searches, created: Date.now() });
  } catch (e) {
    res.status(502).json({ error: 'api', message: e.message });
  }
};
