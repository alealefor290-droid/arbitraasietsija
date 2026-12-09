// Hallintanäkymän krediittiennusteen tarkkuus: python/test_oa_budget.py simuloi kuukauden (sama ajastuskoodi kuin tuotannossa)
// ja kirjoittaa päiväkohtaisen kulutuksen arbit_oa_usage_list-muodossa. Tässä lasketaan PAPERSTATS.usage-ennuste kuun 8., 15. ja 22.
// päivänä ja verrataan kuukauden todelliseen kokonaiskulutukseen (sisältää sovelluksen kirjaamattomat haut).
// Aja: node scripts/oa_usage.test.js   (vaatii python3)
const assert = require('assert'), { execFileSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const PS = require('../lib/paperstats.js');
const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oa-')), 'usage.json');
execFileSync('python3', [path.join(__dirname, '..', 'python', 'test_oa_budget.py'), '--dump', out], { stdio: 'ignore' });
const sims = JSON.parse(fs.readFileSync(out, 'utf8'));
let n = 0, worst = 0;
for (const [k, sim] of Object.entries(sims)) {
  const [share, app] = k.split('|');
  const line = [];
  for (const day of [8, 15, 22]) {
    const now = (sim.t0 + (day - 1) * 86400 + 12 * 3600) * 1000, today = new Date(now).toISOString().slice(0, 10);
    const days = sim.days.filter(r => r.day < today || (r.day === today));
    // saldo tällä hetkellä: pienin tähän mennessä kirjattu (sisältää sovelluksen haut, kuten oikea API-saldo)
    const remaining = Math.min(...days.map(r => r.min_remaining));
    const u = PS.usage({ days, last: { remaining } }, { now });
    const err = (u.worst - sim.used) / sim.used;
    worst = Math.max(worst, Math.abs(err));
    line.push(`${day}. pv ennuste ${Math.round(u.worst)} (${err >= 0 ? '+' : ''}${(err * 100).toFixed(1)} %, ${u.status})`);
    // ennuste ei saa aliarvioida yli 10 %; tila ei saa olla 'budjetissa', jos todellinen kulutus ylittää budjetin miinus varauksen
    assert(err > -0.10, `${k} päivä ${day}: ennuste aliarvioi ${(err * 100).toFixed(1)} %`);
    if (sim.used > 20000 - 2000) assert(u.status !== 'budjetissa' || day < 15, `${k} päivä ${day}: tila budjetissa, vaikka varaus käytetään`);
    n++;
  }
  console.log(`✓ A-osuus ${share * 100} %, sovellus ${app} kr/kk: todellinen ${sim.used} · ${line.join(' · ')}`);
}
console.log(`\n${n} ennustetta, suurin poikkeama ${(worst * 100).toFixed(1)} % – ok`);
