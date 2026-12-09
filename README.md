# Arbitraasietsijä

Etsii vedonlyönnin arbitraaseja eli vetoyhdistelmiä, joilla voitto on varma lopputuloksesta riippumatta. Kertoimet haetaan [The Odds API](https://the-odds-api.com):sta.

Arbitraasietsijä on verkkosovellus (PWA), joka asennetaan puhelimen kotinäytölle selaimen kautta. Siinä ei ole käännösvaihetta eikä omaa palvelinta: tiedostot julkaistaan sellaisenaan, ja selain hakee kertoimet suoraan The Odds API:sta.

## Mitä toimii

- Lähteet: The Odds API (avain), Veikkaus (`api/veikkaus.js`, julkinen sisältörajapinta) ja Kambi-vedonvälittäjät (Unibet, Paf, LeoVegas, Svenska Spel) ilman avainta; sama ottelu yhdistetään lähteiden välillä ajan ja joukkueiden nimien perusteella
- 1X2/voittaja-, yli/alle- ja tasoitusmarkkinat; jääkiekon 1X2 (varsinainen peliaika) pidetään erillään jatkoajan sisältävästä voittajavedosta
- Pörssien (Betfair, Matchbook, Smarkets) komissio vähennetään kertoimista
- Vain valitut vedonvälittäjät (ne joilla on tili); haku tehdään vain niille, joten krediittejä ei kulu turhaan
- Panokset lasketaan ja pyöristetään, voitto näytetään pyöristettyjen panosten pahimman lopputuloksen mukaan
- Vanhentuneet kertoimet ja alkaneet ottelut ohitetaan, epäilyttävän suuret arbitraasit merkitään
- Automaattihaku, selainilmoitukset ja historia (kuinka kauan arbitraasit pysyvät auki, mitkä sivustot esiintyvät useimmin)
- Krediittilaskuri: näyttää, paljonko yksi haku maksaa
- Demotila ilman API-avainta

API-avain ja asetukset tallentuvat vain käyttäjän omaan selaimeen (localStorage).

## Arvovedot

**Arvo**-välilehti vertaa jokaisen vedonvälittäjän kerrointa oikeaan hintaan. Oikea hinta lasketaan Pinnaclen ja pörssien (Betfair, Matchbook, Smarkets) katteettomista kertoimista; jos niitä ei ole, vähintään neljän vedonvälittäjän mediaanista. Arvoveto = todennäköisyys × netto-kerroin − 1 ≥ raja. Panos on ¼ Kelly, enintään 5 % kokonaispanoksesta. **Laaja haku** käy läpi kaikki käynnissä olevat sarjat (näyttää krediittihinnan ennen hakua). Taustahaku ilmoittaa uusista vähintään 4 %:n arvovedoista (`value_min_ev` tiedostossa `python/config.ci.json`). Laskenta: `VALUE` index.html:ssä ja `python/value.py`.

### Analyysimoottori (A/B/C)

Jokainen ehdokas kulkee analyysimoottorin läpi (`lib/engine.js`, sama koodi selaimessa, taustahaussa ja historiallisessa testissä):

- **Todennäköisyys**: marginaaliton markkina (power-menetelmä; terävät eli Pinnacle ja pörssit ensin, muuten mediaani) yhdistettynä tilastomalliin (Poisson + Elo, `lib/fmodel.js`). Yhdistelmän paino ja kalibrointi sovitetaan historiallisesti log lossilla, ei tuotolla. Kielimalli ei arvioi todennäköisyyksiä.
- **Jokaiselle kohteelle**: todennäköisyys ja sen epävarmuusväli, reilu kerroin, paras kerroin, EV ja EV epävarmuuden alarajalla, raja-kerroin (alle sen ei enää kiinnostava), datan kattavuus (mitä dataa on ja mitä puuttuu), riskit (liike vastaan, volatiliteetti, vanhentuminen, kokoonpanot, lepo) ja historiallinen suorituskyky samassa todennäköisyysluokassa.
- **Luokat**: A = vahva ehdokas, B = seurattava, C = ei suositella. Ilmoitukset vain A-luokasta. Tyhjä lista on hyväksyttävä tulos.
- **Historiallinen testi**: `node scripts/backtest.js --download --dir .bt-data` (walk-forward, football-data.co.uk, 8 sarjaa). Ennusteet käyttävät vain ottelua edeltävää dataa ja avauskertoimia; loppukerroin vain CLV:hen. Mittarit: ROI (95 %:n väli), Brier, log loss, CLV, kalibrointi, osumatarkkuus todennäköisyysluokittain. Tulos: `stats/backtest.json`, viikoittain data-haaraan (`.github/workflows/backtest.yml`).
- **Testit**: `node scripts/engine.test.js`.
- **Paper tracking** (ilman panoksia): taustahaku tallentaa jokaisen A-luokan ehdotuksen ennen ottelun alkua Supabaseen (`python/paper.py`, taulu `supabase/paper.sql`), seuraa saman vedonvälittäjän viimeisintä havaittua kerrointa ennen alkua samalta markkinalta (CLV:n vertailuhinta) ja hakee tuloksen. Tallennettuja ennusteita ei voi muuttaa eikä poistaa (tietokannan triggerit). Tulokset: Asetukset → Ilmoitukset → Paper tracking (vain ylläpitäjä, tilastot `lib/paperstats.js`, kaikki testit `bash scripts/test-paper.sh`, CI `.github/workflows/testit.yml`). **Käyttäjän vedonvälittäjät:** vain asetus `paper_books` (vedonvälittäjät, joilla käyttäjällä on tili, esim. `["kambi_ub", "veikkaus"]`). Sitä ei päätellä haun asetuksista eikä The Odds API:n alueesta; ilman listaa saatavuus on tuntematon ja `best_user_*` tyhjä.
  - **Vedonvälittäjät:** suositushetkellä tallennetaan kaikkien ottelusta saatujen välittäjien kertoimet (The Odds API eu-alue, 26 välittäjää, sekä Kambi/Veikkaus/Smarkets/Matchbook), The Odds API:n paras kerroin ja käyttäjälle saatavilla oleva paras kerroin erikseen. API:ssa näkyminen ei tee kertoimesta käyttäjälle saatavaa.
  - **Kerroinhistoria:** A-otteluiden kaikkien välittäjien kertoimet tauluun `arbit_paper_odds` (vain muutokset). CLV kolmella tavalla: moottorin välittäjä, käyttäjän paras välittäjä (kumpikin saman välittäjän omasta viimeisimmästä havaitusta kertoimesta) ja markkinan terävä marginaaliton hinta. **Vertailuhinta ei ole varmistettu sulkeutumishetken kerroin**, vaan viimeisin ennen alkua havaittu kerroin (havaintoaika tallessa); CLV lasketaan vain, jos havainto on enintään 15 min ennen alkua, muuten se puuttuu.
  - **Hakutahti ja krediitit** (`python/oa_sched.py`): sarjan lähin ottelu yli 24 h päässä → 2 h välein, 24 h sisällä → 30 min välein (yli/alle tunnin välein). A-ottelut erillisellä työnkululla `paper-watch.yml` (`python/paper_watch.py`, vain A-otteluiden event ID:t ja markkinat): 1–6 h ennen alkua 15 min välein, viimeinen tunti 5 min välein + loppuhaku ~2 min ennen alkua. Budjetti 20 000 krediittiä/kk, varaus 2 000 on koskematon (kaikki automaattiset haut, myös A-otteluiden viimeinen tunti, loppuvat varausrajalla); ylitysuhassa harvennetaan ensin kaukaisia hakuja. Kulutus kirjataan tauluun `arbit_oa_usage` ja näkyy hallintanäkymässä. Arvio: `python3 python/test_oa_budget.py`.
- **Luotettavuuden validointi**: `node scripts/validate.js --dir .bt-data` (realistiset kertoimet, vuototesti, A-luokan erittely, kalibrointi, CLV). Tulokset ja johtopäätökset: `stats/VALIDOINTI.md`, raakadata `stats/validation.json`.

### Vinkit-osio

Sarjasuodatin (Liiga, NHL, SHL, suuret jalkapallosarjat, Mestarien liiga, Eurooppa-liiga, NBA) ja neljä näkymää: **Arvo** (arvovedot), **Liike** (oikea hinta liikkunut, mutta vedonvälittäjä ei vielä seurannut), **Uutiset** (loukkaantumis- ja kokoonpanouutiset seuraavista otteluista) ja **Ottelut** (kaikki ottelut, paras kerroin ja oikea hinta). Taustahaku tallentaa kertoimet ja ilmoittaa liikkeistä (`move_min_pp`, `move_min_ev`).

### Perustelu ja uutiset

Arvovetoa napauttamalla aukeaa perustelu: mihin oikea hinta perustuu, kuinka paljon kerroin poikkeaa muista, varoitukset sekä ottelun tuoreet uutiset ja loukkaantumiset (Google News, `api/news.js`).

Vertailukohtina toimivat myös ennustemarkkinat Polymarket ja Kalshi (`api/markets.js`, julkiset rajapinnat ilman avaimia).

## Käyttöönotto

### 1. Vercel

1. Valitse Vercelissä **Add New → Project** ja tuo repositorio `arbitraasietsija`.
2. **Framework Preset: Other**. Jätä Build Command ja Output Directory tyhjiksi.
3. Paina **Deploy**. Jokainen muutos GitHubiin julkaistaan jatkossa automaattisesti.

### 2. Testaa puhelimella

Avaa Vercelin antama osoite puhelimella ja lisää sovellus kotinäytölle (iPhone: Jaa → Lisää Koti-valikkoon, Android: valikko → Asenna sovellus). Lisää API-avain asetuksista ja paina **Hae kertoimet**.

Ilmainen The Odds API -taso antaa 500 krediittiä kuukaudessa. Yksi haku maksaa sarjat × markkinat × alueet krediittiä.

### 3. Automaattinen haku ja ilmoitukset puhelimeen

GitHub Actions ajaa `python/arb_finder.py`:n kahden tunnin välein ja lähettää uudet arbitraasit ilmoituksena puhelimeen asennettuun sovellukseen (Web Push, `python/webpush.py`).

1. Lisää GitHubissa **Settings → Secrets and variables → Actions → New repository secret**: `ODDS_API_KEY` ja `VAPID_PRIVATE_KEY`.
2. Avaa sovellus puhelimen kotinäytöltä → **Ilmoitukset puhelimeen → Ota ilmoitukset käyttöön** → kopioi tilaus ja lisää se salaisuudeksi `PUSH_SUBSCRIPTION`.
3. Kokeile: **Actions → Testi-ilmoitus → Run workflow**, sitten **Actions → Arbitraasihaku → Run workflow**.

iPhonessa ilmoitukset toimivat vain kotinäytölle asennetussa sovelluksessa (iOS 16.4+). Jos vaihdat puhelinta tai poistat sovelluksen, ota ilmoitukset uudelleen käyttöön ja päivitä `PUSH_SUBSCRIPTION`.

Hälytykset myös Telegramiin (valinnainen): salaisuudet `TELEGRAM_TOKEN` ja `TELEGRAM_CHAT_ID`.

Sarjat, markkinat ja vedonvälittäjät muutetaan tiedostossa `python/config.ci.json`, hakuväli tiedostossa `.github/workflows/haku.yml` (`cron`).

### 4. Meemikolikkovahti (Solana)

Sovelluksen **Meemit**-sivu näyttää ehdot täyttävät tokenit livenä (päivitys 30 s välein, kun sivu on auki). Ehtoja voi säätää sivun alalaidasta.


`meme/meme_watch.py` seuraa DexScreeneristä uusia Solana-tokeneita 30 minuutin välein ja ilmoittaa samaan sovellukseen, kun token täyttää kaikki ehdot: likviditeetti ja volyymi, huijaustarkistus (RugCheck: riskipisteet, ei vakavia riskejä, LP lukittu), X- tai Telegram-tili ja nopea kasvu. Ilmoitusta napauttamalla aukeaa tokenin DexScreener-sivu.

Ehdot muutetaan tiedostossa `meme/config.json`. Yksittäisen tokenin voi tarkistaa: `python3 meme/meme_watch.py --check <MINT>`.

Ei sijoitusneuvo: valtaosa uusista meemikolikoista menettää arvonsa, eivätkä tarkistukset tunnista kaikkia huijauksia.

## Rakenne

| Tiedosto | Sisältö |
| --- | --- |
| `index.html` | Koko sovellus: Vedot, Meemit, Historia, Asetukset. Arbitraasilaskenta `<script id="core">` |
| `api/odds.js` | Vercel-palvelinfunktio: Kambi-vedonvälittäjien kertoimet The Odds API -muodossa |
| `lib/oddsmerge.js` | Saman ottelun tunnistus eri lähteistä (selain ja palvelin); Python-vastine `python/sources.py` |
| `api/veikkaus.js` | Veikkauksen kertoimet (sarjat haetaan Veikkauksen sarjapuusta) |
| `api/markets.js` | Polymarket + Kalshi -ennustemarkkinat vertailukohdaksi |
| `api/news.js` | Ottelun uutiset ja loukkaantumiset (Google News RSS) |
| `api/meme.js` | Vercel-palvelinfunktio: hakee meemikolikot DexScreeneristä ja RugCheckistä sovellukselle (ei avaimia) |
| `vendor/rubik/` | Fontti (sama kuin Timburissa) |
| `sw.js` | Service worker: sovelluksen runko välimuistiin, kertoimet aina verkosta |
| `manifest.webmanifest`, `icons/` | Kotinäytölle asennus |
| `vercel.json` | Vercelin otsakkeet |
| `python/` | Komentoriviversio: Telegram-hälytykset ja SQLite-historia. `config.ci.json` on automaattihaun asetukset |
| `.github/workflows/haku.yml` | Automaattinen haku GitHub Actionsissa |
| `.github/workflows/testi-ilmoitus.yml` | Testi-ilmoitus puhelimeen |
| `meme/` | Meemikolikkovahti ja sen ehdot (`config.json`) |
| `.github/workflows/meemi.yml` | Meemikolikkovahdin ajastus |
| `python/value.py` | Arvovetojen laskenta taustahakuun |
| `lib/engine.js` | Analyysimoottori: todennäköisyys, epävarmuus, kattavuus, riskit, A/B/C-luokitus |
| `lib/fmodel.js` | Jalkapallon tilastomalli (Poisson + Elo + vedot maalia kohti) palvelimelle ja testille |
| `scripts/backtest.js` | Historiallinen walk-forward-testi, tulos `stats/backtest.json` |
| `scripts/classify.js` | Taustahaun luokittelija (sama moottori kuin sovelluksessa) |
| `python/webpush.py` | Ilmoitusten salaus ja lähetys (RFC 8291, VAPID) |

Kun muutat sovellusta, nosta `sw.js`:n `CACHE`-versiota, jotta puhelimet hakevat uuden version.

## Huom

Tarkista kerroin aina vedonvälittäjän sivulta ennen pelaamista. Suurin osa yli 5 %:n arbitraaseista on vanhentuneita kertoimia tai sääntöeroja. Vedonvälittäjät rajoittavat usein arbitraasipelaajien tilejä. Pelaa vastuullisesti.
