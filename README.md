# Arbitraasietsijä

Etsii vedonlyönnin arbitraaseja eli vetoyhdistelmiä, joilla voitto on varma lopputuloksesta riippumatta. Kertoimet haetaan [The Odds API](https://the-odds-api.com):sta.

Arbitraasietsijä on verkkosovellus (PWA), joka asennetaan puhelimen kotinäytölle selaimen kautta. Siinä ei ole käännösvaihetta eikä omaa palvelinta: tiedostot julkaistaan sellaisenaan, ja selain hakee kertoimet suoraan The Odds API:sta.

## Mitä toimii

- 1X2/voittaja-, yli/alle- ja tasoitusmarkkinat
- Pörssien (Betfair, Matchbook, Smarkets) komissio vähennetään kertoimista
- Vain valitut vedonvälittäjät (ne joilla on tili); haku tehdään vain niille, joten krediittejä ei kulu turhaan
- Panokset lasketaan ja pyöristetään, voitto näytetään pyöristettyjen panosten pahimman lopputuloksen mukaan
- Vanhentuneet kertoimet ja alkaneet ottelut ohitetaan, epäilyttävän suuret arbitraasit merkitään
- Automaattihaku, selainilmoitukset ja historia (kuinka kauan arbitraasit pysyvät auki, mitkä sivustot esiintyvät useimmin)
- Krediittilaskuri: näyttää, paljonko yksi haku maksaa
- Demotila ilman API-avainta

API-avain ja asetukset tallentuvat vain käyttäjän omaan selaimeen (localStorage).

## Käyttöönotto

### 1. Vercel

1. Valitse Vercelissä **Add New → Project** ja tuo repositorio `arbitraasietsija`.
2. **Framework Preset: Other**. Jätä Build Command ja Output Directory tyhjiksi.
3. Paina **Deploy**. Jokainen muutos GitHubiin julkaistaan jatkossa automaattisesti.

### 2. Testaa puhelimella

Avaa Vercelin antama osoite puhelimella ja lisää sovellus kotinäytölle (iPhone: Jaa → Lisää Koti-valikkoon, Android: valikko → Asenna sovellus). Lisää API-avain asetuksista ja paina **Hae kertoimet**.

Ilmainen The Odds API -taso antaa 500 krediittiä kuukaudessa. Yksi haku maksaa sarjat × markkinat × alueet krediittiä.

### 3. Automaattinen haku

GitHub Actions ajaa `python/arb_finder.py`:n kahden tunnin välein. Jokaisesta uudesta arbitraasista tehdään issue (tunniste `arbitraasi`), josta GitHub-sovellus lähettää ilmoituksen puhelimeen.

1. Lisää GitHubissa **Settings → Secrets and variables → Actions → New repository secret**: `ODDS_API_KEY`.
2. Kokeile: **Actions → Arbitraasihaku → Run workflow**.
3. Asenna puhelimeen GitHub-sovellus ja salli sen ilmoitukset.

Hälytykset myös Telegramiin (valinnainen): luo botti **@BotFather**illa, lähetä sille viesti, hae chat id osoitteesta `https://api.telegram.org/bot<TOKEN>/getUpdates` ja lisää salaisuudet `TELEGRAM_TOKEN` ja `TELEGRAM_CHAT_ID`.

Sarjat, markkinat ja vedonvälittäjät muutetaan tiedostossa `python/config.ci.json`, hakuväli tiedostossa `.github/workflows/haku.yml` (`cron`).

## Rakenne

| Tiedosto | Sisältö |
| --- | --- |
| `index.html` | Koko sovellus: käyttöliittymä ja laskenta (`<script id="core">`) |
| `sw.js` | Service worker: sovelluksen runko välimuistiin, kertoimet aina verkosta |
| `manifest.webmanifest`, `icons/` | Kotinäytölle asennus |
| `vercel.json` | Vercelin otsakkeet |
| `python/` | Komentoriviversio: Telegram-hälytykset ja SQLite-historia. `config.ci.json` on automaattihaun asetukset |
| `.github/workflows/haku.yml` | Automaattinen haku GitHub Actionsissa |

Kun muutat sovellusta, nosta `sw.js`:n `CACHE`-versiota, jotta puhelimet hakevat uuden version.

## Huom

Tarkista kerroin aina vedonvälittäjän sivulta ennen pelaamista. Suurin osa yli 5 %:n arbitraaseista on vanhentuneita kertoimia tai sääntöeroja. Vedonvälittäjät rajoittavat usein arbitraasipelaajien tilejä. Pelaa vastuullisesti.
