// Ilmainen konekäännös suomeksi (Google Kääntäjän julkinen verkkokäännös, ei avainta).
// Kääntää rivit yhdellä kutsulla; jos käännös epäonnistuu, palauttaa alkuperäiset.
async function toFinnish(lines, ms = 6000) {
  const src = lines.map(s => String(s || '').replace(/\s+/g, ' ').trim());
  const idx = src.map((s, i) => (s && !/^[\x00-\x7F]*$/.test(s) && /[äöå]/i.test(s) ? -1 : i)).filter(i => i >= 0 && src[i]);
  if (!idx.length) return src;
  const out = src.slice();
  // paloissa, jotta osoite ei kasva liian pitkäksi
  const parts = []; let cur = [], len = 0;
  for (const i of idx) { const l = encodeURIComponent(src[i]).length + 3; if (len + l > 4500 && cur.length) { parts.push(cur); cur = []; len = 0; } cur.push(i); len += l; }
  if (cur.length) parts.push(cur);
  await Promise.all(parts.map(async part => {
    try {
      const q = part.map(i => src[i]).join('\n');
      const r = await fetch('https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=fi&dt=t&q=' + encodeURIComponent(q), { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(ms) });
      if (!r.ok) return;
      const d = await r.json();
      const txt = (d[0] || []).map(x => x[0]).join('');
      const res = txt.split('\n');
      if (res.length === part.length) part.forEach((i, k) => { if (res[k].trim()) out[i] = res[k].trim(); });
    } catch (e) { /* jätetään alkuperäinen */ }
  }));
  return out;
}
module.exports = { toFinnish };
