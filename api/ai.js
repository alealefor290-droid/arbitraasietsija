// Vercel-palvelinfunktio: POST /api/ai
// Tekoälyn yhteenvedot ja avustaja Groqin ilmaisella tasolla (avain Vercelin ympäristömuuttujassa GROQ_API_KEY).
// Vain sovelluksen jäsenet (kutsukoodilla liittyneet) voivat käyttää: tunniste tarkistetaan Supabasesta.
// Runko: { mode: "match" | "chat", context: "…sovelluksen data tekstinä…", question?: "…", history?: [{role, content}] }

const SB_URL = 'https://accutsjtymtgmwmlaqii.supabase.co';
const SB_KEY = 'sb_publishable_lj_L9CcqwB5My5bKuEcVVw_y2DW2g1R';
// Palveluntarjoaja: Groq (GROQ_API_KEY) tai Google Gemini (GEMINI_API_KEY) – molemmissa ilmainen taso, OpenAI-yhteensopiva rajapinta
// avaimen muoto ratkaisee palvelun (Groqin avaimet alkavat gsk_), vaikka muuttujan nimi olisi toinen
const KEY = process.env.GROQ_API_KEY || process.env.GEMINI_API_KEY || '';
const PROV = /^gsk_/.test(KEY.trim())
  ? { name: 'Groq', base: 'https://api.groq.com/openai/v1', key: KEY.trim(), prefer: ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'llama-3.1-8b-instant'], ok: id => /llama|gpt-oss|qwen|mistral/i.test(id) && !/guard|whisper|tts|vision/i.test(id) }
  : { name: 'Gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai', key: KEY.trim(), prefer: ['gemini-2.5-flash', 'gemini-2.0-flash'], ok: id => /flash/i.test(id) && !/image|tts|live|audio|embedding|thinking|exp/i.test(id) };
const GROQ = PROV.base;
const okTokens = new Map(), hits = new Map();
let model = process.env.GROQ_MODEL || null, modelT = 0;

async function member(token) {
  if (!token) return false;
  const c = okTokens.get(token); if (c && Date.now() - c < 15 * 60e3) return true;
  const r = await fetch(`${SB_URL}/rest/v1/rpc/arbit_me`, { method: 'POST', headers: { apikey: SB_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_token: token }), signal: AbortSignal.timeout(8000) }).catch(() => null);
  const d = r && r.ok ? await r.json().catch(() => null) : null;
  if (d && d.name) { okTokens.set(token, Date.now()); return true; }
  return false;
}
async function pickModel(key, force) {
  if (model && !force) return model;
  if (!force && Date.now() - modelT < 600e3 && model) return model;
  const r = await fetch(`${GROQ}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
  const ids = r.ok ? ((await r.json()).data || []).map(m => String(m.id).replace(/^models\//, '')) : [];
  // uusin sopiva malli ensin (Geminillä numerojärjestys), muuten suosikkilista
  const fit = ids.filter(PROV.ok).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  model = (PROV.name === 'Gemini' ? null : PROV.prefer.find(m => ids.includes(m))) || (PROV.name === 'Gemini' ? fit.find(id => !/lite|preview/i.test(id)) || fit[0] : fit[0]) || PROV.prefer[0];
  modelT = Date.now();
  return model;
}

const SYSTEM = `Olet Arbit-sovelluksen analyytikko. Kirjoitat aina suomeksi, lyhyesti ja selkeästi.
Säännöt:
- Käytä VAIN annettua dataa. Älä keksi tilastoja, pelaajia, uutisia tai kertoimia. Jos tieto puuttuu, sano se.
- Numerot (kertoimet, prosentit, EV) kopioi datasta sellaisenaan.
- EV = odotettu tuotto: kerroin vs. reilu hinta. Arvo syntyy pitkällä aikavälillä, yksittäinen veto voi aina hävitä.
- Älä lupaa voittoja. Älä kehota pelaamaan isoilla panoksilla.
- Datassa on kaikki lajit (jalkapallo, jääkiekko, koripallo, tennis). Kun kysytään yleisesti, kerro useammasta lajista, ellei käyttäjä rajaa.
- Muotoile vastaus muutamaksi lyhyeksi kappaleeksi tai luetteloksi, ei otsikoita.
- Todennäköisyydet, reilut kertoimet, EV:t ja luokat (A = vahva ehdokas, B = seurattava, C = ei suositella) tulevat sovelluksen tilastolliselta analyysimoottorilta. ÄLÄ koskaan arvioi tai muuta niitä itse, äläkä nosta luokkaa.
- Älä koskaan kutsu vetoa varmaksi, riskittömäksi tai "lukoksi". Jos moottori ei suosittele mitään, sano se selvästi: pelaamatta jättäminen on hyvä päätös.`;

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST' });
  const key = PROV.key;
  if (!key) return res.status(200).json({ error: 'nokey' });
  const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const token = req.headers['x-arbit-token'];
  if (!(await member(token))) return res.status(401).json({ error: 'Vain jäsenille' });
  // käyttäjäkohtainen jarru: 40 pyyntöä / 10 min
  const now = Date.now(), h = (hits.get(token) || []).filter(t => now - t < 600e3); h.push(now); hits.set(token, h);
  if (h.length > 40) return res.status(429).json({ error: 'Liikaa pyyntöjä – odota hetki.' });

  const ctx = String(b.context || '').slice(0, 16000);
  const messages = [{ role: 'system', content: SYSTEM }];
  if (b.mode === 'match') {
    messages.push({ role: 'user', content: `Ottelun data:\n${ctx}\n\nKirjoita analyysi (enintään 170 sanaa) MOOTTORIN ARVION kohteesta. Käy lyhyesti läpi tässä järjestyksessä: 1) miksi kohde on kiinnostava (tai miksi mikään ei ole), 2) mitkä tilastot tukevat sitä, 3) mitkä tekijät puhuvat sitä vastaan, 4) arvioitu todennäköisyys ja reilu kerroin, 5) millä kertoimella kohde ei enää ole kiinnostava, 6) mitä tietoja puuttuu. Kopioi kaikki luvut datasta sellaisenaan, älä laske uusia. Jos luokka on B tai C, sano selvästi ettei kohdetta suositella pelattavaksi (B = seurattava). Ei otsikoita, ei luettelomerkkejä yli kuuden.` });
  } else {
    messages.push({ role: 'user', content: `Sovelluksen ajantasainen data (${new Date().toLocaleString('fi-FI', { timeZone: 'Europe/Helsinki' })}):\n${ctx}` });
    messages.push({ role: 'assistant', content: 'Selvä, vastaan vain tämän datan perusteella.' });
    for (const m of (Array.isArray(b.history) ? b.history : []).slice(-8)) if (m && /^(user|assistant)$/.test(m.role)) messages.push({ role: m.role, content: String(m.content || '').slice(0, 1500) });
    messages.push({ role: 'user', content: String(b.question || '').slice(0, 800) });
  }
  const call = async m => fetch(`${GROQ}/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    // päättelevät mallit (gpt-oss, Gemini 2.5+) kuluttavat osan tokeneista ajatteluun -> reilu raja ja kevyt päättely
    body: JSON.stringify({ model: m, messages, temperature: 0.3, max_tokens: b.mode === 'match' ? 1200 : 1800, ...(/gpt-oss|gemini-(2\.5|[3-9])/i.test(m) ? { reasoning_effort: 'low' } : {}) }), signal: AbortSignal.timeout(28000),
  });
  try {
    let m = await pickModel(key), r = await call(m);
    if (r.status === 404 || r.status === 400) { m = await pickModel(key, true); r = await call(m); }
    // ilmaisen kiintiön loppuessa kevyempi malli (sillä on oma, isompi päiväkiintiö)
    if (r.status === 429) { const alt = PROV.name === 'Groq' ? ['llama-3.1-8b-instant', 'openai/gpt-oss-20b'] : ['gemini-2.0-flash', 'gemini-2.5-flash-lite'];
      for (const a of alt.filter(x => x !== m)) { const r2 = await call(a); if (r2.ok) { r = r2; m = a; break; } } }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(200).json({ error: r.status === 429 ? 'Ilmainen kiintiö täynnä hetkeksi – yritä myöhemmin.' : (d.error && d.error.message) || `HTTP ${r.status}` });
    const ch = (d.choices || [])[0] || {}, text = (ch.message || {}).content || '';
    if (!text.trim()) return res.status(200).json({ error: 'Tekoäly ei antanut vastausta – yritä uudelleen.' });
    res.status(200).json({ text: text.replace(/<think>[\s\S]*?<\/think>/g, '').trim() + (ch.finish_reason === 'length' ? ' …' : ''), model: m, provider: PROV.name });
  } catch (e) { res.status(200).json({ error: e.message }); }
};
