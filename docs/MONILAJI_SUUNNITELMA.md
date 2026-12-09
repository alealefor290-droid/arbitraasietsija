# Arbit – monilajisen analyysimoottorin selvitys ja toteutussuunnitelma

Laadittu 9.12.2026. Tämä on selvitys ja suunnitelma. Tuotantokoodiin (moottori, A/B/C-luokitus, taustahaku, käyttöliittymä) ei ole tehty muutoksia.

Lähteet:
- **Koodi:** main-haara 8ea4b3b.
- **Datan kattavuus:** Testiaineisto-työnkulun ajo 9.12. klo 10.59 UTC (`snapshot.yml`). Se tallentaa yhden hetken tilanteen sovelluksen kaikista rajapinnoista.
- **The Odds API:** sivuston dokumentaatio (v4-opas, sports-apis, betting-markets, historical-odds-data, hinnasto), luettu 9.12.
- **Kulutusarviot:** laskettu nykyisellä ajastuslogiikalla (`python/oa_sched.py`).

Kohdat, joita en pystynyt tarkistamaan, on merkitty **[tarkistamatta]**. Syy: tämän ympäristön verkkorajaus esti sivut tennis-data.co.uk, sportsbookreviewsonline.com, moneypuck.com, oracleselixir.com ja opendota.com. Ne tarkistetaan vaiheessa 1 GitHub Actionsissa, jossa verkko on avoin.

---

## 0. Tiivistelmä

1. **Moottori on rakenteeltaan jo lajiriippumaton, mutta sisältö on jalkapallon.**
   - `lib/engine.js` poistaa marginaalin, yhdistää markkinan ja mallin, laskee epävarmuuden ja luokittelee. Tämä toimii mille tahansa 2- tai 3-tieselle markkinalle.
   - Lajikohtaisia ovat tilastomalli, datan kattavuuden kohteet (laukaukset, xG) ja historiallinen kalibrointi. Kaikki kolme ovat olemassa vain jalkapallolle.
   - Muut lajit eivät voi nousta A-luokkaan, koska kalibrointi puuttuu. Tämä on oikein ja pidetään.
2. **Jalkapallonkaan tilastomalli ei päihitä markkinaa.**
   - Historiallisessa testissä mallin paino on sovitettu nollaan sekä 1X2:ssa että yli/alle-markkinassa (`w = 0`). Log loss: markkina 0,971, malli 0,987.
   - A-luokan ROI:n 95 %:n luottamusväli sisältää nollan (1X2: −7 %…+16 %, yli/alle: −23 %…+7 %). CLV on positiivinen.
   - Muissa lajeissa lähtökohta on sama: ensin pitää osoittaa, että malli tuo markkinan päälle jotain. Muuten "analyysi" on marginaalista puhdistettu markkinahinta.
3. **The Odds API -kiintiö on jo lähes käytetty.**
   - Nykyinen 9 sarjan ajastus kuluttaa arviolta 13 000–16 000 krediittiä kuussa (budjettisimulaatio). Automaattisille hauille on tilaa korkeintaan 18 000.
   - Yksi joka päivä pelaava sarja lisää (NHL/NBA/MLB-tyyppinen) maksaa nykytahdilla noin 2 200 krediittiä kuussa, kevyellä tahdilla noin 1 000.
   - Uusien lajien kertoimet pitää siis kerätä ensisijaisesti ilmaisista lähteistä (Kambi, Matchbook, Smarkets, Polymarket, Kalshi, Veikkaus).
   - The Odds API:n historiadata (10 krediittiä per kutsu) ei riitä kokonaisten kausien validointiin tällä kiintiöllä.
4. **Laadukkaasti nykyisillä tai ilmaisilla lähteillä toteutettavissa** (järjestyksessä):
   - jääkiekko (NHL)
   - NFL
   - tennis (ATP/WTA, edellyttää ilmaisen historiadatan tarkistamista)
   - NBA
   - Liiga ja SHL kokeellisena
   - MLB kauden alkaessa huhtikuussa
5. **Vaativat uusia datalähteitä**, eikä niitä voi validoida nykyisillä lähteillä:
   - EuroLeague (tilastot kyllä, historialliset kertoimet puuttuvat)
   - lentopallo (ei tilasto- eikä kerroinhistoriaa)
   - e-urheilu (The Odds API ei kata, ja Kambi-haku suodattaa e-urheilun nyt tarkoituksella pois)

   Nämä jäävät "kokeellinen, ei luokitusta" -tilaan, kunnes dataa on.
6. **Tärkein yksittäinen toimenpide on oman kerroinarkiston kerääminen nyt.** Kun kaikkien lajien kertoimet (avaus ja viimeisin ennen alkua) tallennetaan ilmaisista lähteistä, 6–12 kuukauden päästä on oma historiallinen aineisto lajeista, joista sitä ei saa muualta.

---

## 1. Nykyisen arkkitehtuurin auditointi

### 1.1 Komponentit

| Osa | Tiedosto | Mitä tekee | Lajisidonnaisuus |
|---|---|---|---|
| Analyysimoottori | `lib/engine.js` | Marginaalin poisto (power), markkinan ja mallin logaritminen yhdistely (w, T), epävarmuus, datan kattavuus, riskit, A/B/C | Rakenne yleinen. Kattavuuskohteet (`shots`, `xg`) ovat jalkapallon. `CFG`-rajat yhteiset kaikille lajeille. |
| Luokittelija (tausta) | `scripts/classify.js` | Ajaa moottorin taustahaun otteluille | Malli ja historialliset parametrit vain jalkapallolle (`isFootball`). Muilla `w = 0,1`, `validated: false`. |
| Luokittelija (selain) | `index.html`: `engEval`, `engParams`, `engModel`, `engCoverage` | Sama sovelluksessa | Jalkapallo validoitu. NHL/Liiga ja tennis malli ilman validointia. |
| Tilastomallit | `api/model.js`, `lib/fmodel.js`, `index.html` `matchModel` | Jalkapallo: Poisson + Elo (football-data.co.uk). NHL/Liiga: Poisson tehdyistä ja päästetyistä maaleista. Tennis: rankingpisteiden suhde. NBA: vain poissaolot ja peliohjelma. | Ks. 1.3 |
| Historiallinen testi | `scripts/backtest.js` → `stats/backtest.json` | Walk-forward, avaus vs. sulku, log loss, Brier, ROI, CLV, kalibrointi | Vain jalkapallo: 8 sarjaa, kaudet 2020/21–, 18 852 ottelua |
| Kerroinlähteet | `api/odds.js` (Kambi), `api/veikkaus.js`, `api/smarkets.js`, `api/matchbook.js`, `api/markets.js` (Polymarket, Kalshi), `lib/oddsapi.js` + `python/arb_finder.py` (The Odds API) | | Ks. 1.2 |
| The Odds API -ajastus | `python/oa_sched.py` | Krediittibudjetti, 2 000 varaus | 9 sarjaa: 7 jalkapallo, NHL, NBA |
| Paper tracking | `python/paper.py`, `paper_watch.py`, Supabase | A-ehdotusten seuranta, CLV | Lajiriippumaton |

### 1.2 Mitä kertoimia kustakin lajista nyt saadaan

Tilanne yhdellä hetkellä 9.12. klo 10.59 UTC. Joulukuu: MLB on kauden ulkopuolella.

| Laji | Kambi (Unibet, Paf, LeoVegas) | Matchbook (pörssi) | Smarkets (pörssi) | Polymarket / Kalshi | Veikkaus | The Odds API (nyt haetaan) |
|---|---|---|---|---|---|---|
| Jalkapallo | 552 ott., 1X2 + yli/alle | 114 ott., 1X2 + yli/alle | 150 ott., 1X2 | EPL, LaLiga, Serie A, UCL, UEL… | 6 pääsarjaa + UCL/UEL | 7 sarjaa |
| Jääkiekko | 231 ott. (NHL 18, Liiga 36, AHL, Allsvenskan, NCAA…), 3-tie | 2 | 5 | NHL 75 ott., voittaja + yli/alle | Liiga, NHL | NHL |
| Koripallo | 255 ott. (NBA 18, NCAAB 96, EuroCup, FIBA…), voittaja | 22 | 17 | NBA 122, EuroLeague 17, voittaja + yli/alle | – | NBA |
| Tennis | 336 ott. (valtaosa ITF), voittaja | 22 | – | ATP 48 | – | – |
| NFL | NFL 48, NCAAF 21, voittaja | 1 | – | NFL 62, voittaja + yli/alle | – | – |
| Baseball | (kausi tauolla) | (tauolla) | – | – | – | – |
| Lentopallo | 66 ott. (CEV, Mestaruusliiga 3…), voittaja | – | – | – | – | ei saatavilla |
| E-urheilu | suodatetaan pois (`python/sources.py`) | – | – | – | – | ei saatavilla |

Huomiot:
- **Kambin kolme operaattoria ovat yksi hinnoittelija.** Unibet, Paf ja LeoVegas käyttävät samaa Kambi-alustaa ja niillä on lähes samat kertoimet, mutta moottori laskee ne kolmeksi vedonvälittäjäksi (`nBooks`). Tämä paisuttaa "vedonvälittäjien määrää" ja konsensuksen luotettavuutta kaikissa lajeissa, myös jalkapallossa. Korjaus on moottorimuutos ja vaatii erillisen hyväksyntäsi. Sitä ei ole tehty.
- **Pörssit ovat ainoa terävä viite monessa lajissa.** Pinnacle on käytössä vain The Odds API:n kautta NHL:ssä, NBA:ssa ja 7 jalkapallosarjassa. Muissa lajeissa terävä viite on Matchbook/Smarkets/Polymarket/Kalshi, jos niitä on. Niiden likviditeetti pienissä sarjoissa on heikko, ja engine.js ohittaa nyt vain alle 5 €:n tarjoukset (Matchbook `MIN_AMOUNT`).
- **Kambin jääkiekko on 3-tie** (varsinainen peliaika), Polymarketin/Kalshin ja Pinnaclen 2-tie (jatkoajan kanssa). Moottori käsittelee ne eri markkinoina (`h2h_3_way` vs. `h2h`). Se on oikein, mutta vertailukelpoinen terävä viite 3-tie-markkinalle puuttuu usein.
- **Tenniksen virta on enimmäkseen ITF-tasoa.** Niistä ei ole tilastoja eikä luotettavaa markkinaa. ATP/WTA-pääsarjan otteluita on päivittäin vähemmän.

### 1.3 Nykyiset tilastomallit muissa lajeissa

| Laji | Malli nyt | Validoitu? | Arvio |
|---|---|---|---|
| NHL | Poisson kauden tehdyistä ja päästetyistä maaleista, kotietu 1,06, väsymys- ja maalivahtikorjaus (ESPN) | Ei | Kehikko on järkevä, mutta parametrit ovat käsin asetettuja. Laukaus- ja xG-data puuttuu, ja maalivahdin taso on mukana vain muistiinpanona. |
| Liiga | Sama Poisson (liiga.fi) | Ei | Sama |
| Tennis | p = pisteet_A / (pisteet_A + pisteet_B) (ranking) | Ei | Karkea. Alusta, syöttö- ja palautustilastot sekä vire puuttuvat. |
| NBA | Ei mallia: vain poissaolot ja levot (ESPN) | – | – |
| Muut | Ei mallia | – | – |

Moottorin turvarakenne toimii: koska `validated: false`, kohta "kalibrointi vahvistettu" ei täyty, eikä mikään muu laji kuin jalkapallo voi olla A. Tämä säilytetään.

### 1.4 Rakenteelliset puutteet monilajisuudelle

1. **Lajin tunnistus on tekstihakua** (`sportOf`, `leagueOf`, `isFootball`). Tarvitaan yksi lajikoodisto (`sport`, `league`), jonka kaikki lähteet ja moottori jakavat.
2. **Datan kattavuuden kohteet ovat jalkapallon** (laukaukset, xG). Muissa lajeissa kattavuus jää rakenteellisesti matalaksi, ja vaikutus on sattumanvarainen. Kattavuuskohteiden on oltava lajikohtainen lista.
3. **Moottorin rajat (`CFG`) ovat yhteiset** (minEdge 3 %, kerroinväli 1,3–6,0, 5 vedonvälittäjää, kattavuus 75/45 %). Pyysit, ettei jalkapallon rajoja siirretä automaattisesti muihin lajeihin. Tarvitaan siis lajikohtainen rajasarja, joka on oletuksena tyhjä: ilman sitä laji ei voi saada A-luokkaa.
4. **Historiallinen testi on jalkapallon CSV-muodolle kirjoitettu.** Tarvitaan yleinen testirunko (walk-forward, metriikat, raportti), johon kukin laji tuo oman datalataajansa ja mallinsa.
5. **Kerroinhistoriaa tallennetaan vain A-ehdotuksista** (`arbit_paper_odds`). Muista ei jää avaus- eikä sulkukerrointa talteen.

---

## 2. Historiallisen datan saatavuus lajeittain

| Laji | Tilastot (ilmainen) | Historialliset kertoimet | Tila |
|---|---|---|---|
| Jalkapallo | football-data.co.uk (laukaukset, avaus + sulku, Pinnacle) | Sama | **Käytössä ja validoitu** |
| NHL | NHL:n virallinen rajapinta api-web.nhle.com (ottelut, laukaukset, maalivahdit; jo käytössä). MoneyPuck (xG) **[tarkistamatta: ehdot]** | The Odds API -historia vuodesta 2020 (maksaa krediittejä). sportsbookreviewsonline-arkisto **[tarkistamatta: viimeisin kausi]** | Tilastot hyvät, kertoimet ratkaistava |
| Liiga | liiga.fi:n julkinen rajapinta (ottelut, pelaajat; jo käytössä) | The Odds API vasta 10.2.2025 alkaen | Lyhyt historia |
| SHL, HockeyAllsvenskan | stats.swehockey.se **[tarkistamatta]** | The Odds API 6.11.2021 alkaen | Kertoimet maksullisia |
| NBA | ESPN (tulokset, poissaolot; käytössä). stats.nba.com estää usein pilvipalvelimet **[tarkistamatta]** | The Odds API 2020 alkaen. sportsbookreviewsonline **[tarkistamatta]** | Tilastojen lähde ratkaistava |
| EuroLeague | Virallinen tilastorajapinta **[tarkistamatta]** | The Odds API 2020 alkaen | Kertoimet maksullisia |
| Tennis | tennis-data.co.uk (tulokset, ranking, alusta, kertoimet) **[tarkistamatta]**. Jeff Sackmannin ATP/WTA-aineisto (syöttötilastot; lisenssi tiettävästi ei-kaupallinen) **[tarkistamatta]** | tennis-data.co.uk **[tarkistamatta: avaus vai sulku]** | Paras ilmainen kokonaisuus, jos tarkistus menee läpi |
| NFL | nflverse / nfldata (Lee Sharpe) `games.csv` vuodesta 2006: `spread_line`, `total_line`, tulos, olosuhteet (tarkistettu). Lähdettä ja sitä, onko kyse avaus- vai sulkulinjasta, ei kerrota. Moneyline-saraketta ei ole dokumentissa. | Linjat (tasoitus, yli/alle) samasta tiedostosta | Hyvä tasoitus- ja yli/alle-testiin |
| MLB | MLB:n tilastorajapinta (statsapi; ehdot rajoittavat kaupallista käyttöä) **[tarkistamatta]** | The Odds API 2020 alkaen | Kertoimet maksullisia |
| Lentopallo | Ei tunnettua ilmaista, kattavaa lähdettä | Ei | **Ei toteutettavissa** ilman uutta lähdettä |
| E-urheilu | OpenDota (Dota 2), Oracle's Elixir (LoL) **[tarkistamatta]**. CS2: HLTV kieltää kaavinnan **[tarkistamatta]** | Ei ilmaista. Nykyiset lähteet eivät tarjoa kertoimia. | **Ei toteutettavissa** ilman uutta kerroinlähdettä |

Oma kerroinarkisto (vaihe 1) tuottaa avaus- ja sulkukertoimet kaikista nykyisten lähteiden lajeista tästä eteenpäin, ilman krediittikuluja.

---

## 3. The Odds API: mitä tilauksesi kattaa ja paljonko datankeruu maksaa

### 3.1 Tilaus

- 20 000 krediittiä kuussa = **START 20K, 30 $/kk**. Dokumentaation mukaan se sisältää kaikki lajit, kaikki vedonvälittäjät, kaikki markkinat ja historiadatan.
- Hinta: `/odds`-kutsu maksaa **markkinat × alueet**, ja yksi kutsu kattaa koko sarjan kaikki ottelut. Tyhjä vastaus on ilmainen, samoin `/sports` ja `/events`.
- `/events/{id}/odds` (lisämarkkinat ja pelaajamarkkinat) maksaa palautuneet markkinat × alueet, **jokaisesta ottelusta erikseen**.
- Historia: `/historical/.../odds` maksaa **10 × markkinat × alueet** per kutsu. Yksittäisen ottelun historia maksaa 10 per markkina per alue per ottelu. Peruskertoimet on saatavilla 6.6.2020 alkaen ja lisämarkkinat 3.5.2023 alkaen. Tilannekuva otetaan 5 minuutin välein (ennen syyskuuta 2022 10 minuutin välein).

### 3.2 Lajien ja markkinoiden kattavuus

| Laji | Sarja-avaimet | Peruskertoimet (eu) | Lisämarkkinat | Pelaajamarkkinat |
|---|---|---|---|---|
| Jääkiekko | `icehockey_nhl`, `icehockey_liiga`, `icehockey_mestis`, `icehockey_sweden_hockey_league`, `icehockey_sweden_allsvenskan`, `icehockey_ahl` (ei KHL:ää) | h2h; spreads/totals "pääosin USA:n lajit ja vedonvälittäjät" | erämarkkinat (`h2h_p1`, `totals_p1`…) pääosin USA:n vedonvälittäjillä | NHL: maalit, pisteet, laukaukset, **lähinnä USA:n vedonvälittäjillä** |
| Koripallo | `basketball_nba`, `basketball_euroleague`, `basketball_wnba`, `basketball_ncaab`, `basketball_nbl` | h2h, spreads, totals | neljännekset ja puoliajat | NBA: pisteet, levypallot, syötöt… (USA) |
| Tennis | turnauskohtaiset avaimet (`tennis_atp_wimbledon` ym., noin 100) | h2h | erämarkkinat (`h2h_s1`, `totals_s1`) | Ei |
| NFL | `americanfootball_nfl` (+ NCAAF) | h2h, spreads, totals | neljännekset, puoliajat | Kyllä (USA) |
| MLB | `baseball_mlb` (+ NPB, KBO) | h2h, spreads, totals | 1.–5. vuoroparit | Kyllä (USA) |
| Lentopallo | **ei** | – | – | – |
| E-urheilu | **ei** | – | – | – |

**Johtopäätös pelaajamarkkinoista:** The Odds API:n pelaajamarkkinat ovat käytännössä USA:n vedonvälittäjien hintoja. Niitä et voi pelata Suomesta, ja jokainen ottelu maksaa erikseen. Niitä ei kannata hakea. Pelaajamarkkinat kannattaa rakentaa Kambin ja Veikkauksen tarjonnasta (`api/props.js` on jo olemassa) ja omista malleista.

### 3.3 Kuukausikulutuksen arvio

Simulaatio nykyisellä ajastuksella (`oa_sched.plan_base`, normaali taso) ja "kevyellä" profiililla:
- **Nykyinen:** h2h 30 min välein, kun lähin ottelu alkaa 24 h sisällä, muuten 2 h välein. Totals tunnin välein.
- **Kevyt:** h2h 2 h välein ja 30 min välein vain viimeiset 3 h ennen alkua. Totals 2 h välein.

Laskelma: eu-alue, 30 vuorokautta, tyypillinen viikkorytmi.

| Sarjatyyppi | Nykyinen tahti | Kevyt tahti |
|---|---|---|
| Joka päivä pelaava (NHL, NBA, MLB) | 2 160 | 990 |
| NFL (su, ma, to) | 990 | 560 |
| EuroLeague (ti, to, pe) | 1 140 | 630 |
| Liiga tai SHL (4 iltaa viikossa) | 1 330 | 620 |
| Tennisturnaus (yksi avain, joka päivä) | 2 160 | 1 290 |
| Jalkapallosarja (viikonloppu + joka toinen keskiviikko) | 1 220 | 640 |

Nykyinen kuorma (budjettitesti `python/test_oa_budget.py`): automaattiset haut 12 900–16 300 krediittiä kuussa riippuen A-ottelujen määrästä. Lisäksi sovelluksen omat haut ja 2 000 krediitin varaus. **Vapaata tilaa on noin 1 500–5 000 krediittiä kuussa**, ja raskaimmissa skenaarioissa jo nyt muutama A-ottelu jää ilman loppuhavaintoa.

Historiadatan hinta (arvio): yhden NHL-kauden sulkukertoimet vaativat tilannekuvan jokaisen alkamisajan kohdalta. Noin 190 pelipäivää × noin 5 alkamisaikaa × 10 krediittiä ≈ **9 500 krediittiä per markkina**. Avauskertoimet päivittäisellä tilannekuvalla noin 1 900 lisää. Kahden kauden testi yhdestä lajista veisi koko kuukauden kiintiön.

### 3.4 Priorisointi ja hakutiheys

1. **Kerroinvertailu ja analyysi uusiin lajeihin ilmaisista lähteistä:** Kambi, Matchbook, Smarkets, Polymarket/Kalshi, Veikkaus. Ne kattavat NHL:n, NBA:n, NFL:n, tenniksen, lentopallon, Liigan ja (kaudella) MLB:n.
2. **The Odds API:a lisätään vain, jos se tuo terävän viitteen (Pinnacle), jota ei muuten ole**, ja vain sitten, kun uuden ajastuksen todellinen kulutus on nähty 2–3 viikon ajalta (ylläpitäjän käyttönäkymä).
   - Ehdokas 1: `icehockey_liiga` kevyellä tahdilla (noin 620/kk). Liigasta ei ole muuta terävää viitettä.
   - Ehdokas 2: `americanfootball_nfl` kevyellä tahdilla (noin 560/kk) ja vain kauden loppuun (helmikuu).
   - Muut vasta, kun kiintiötä vapautuu tai tilausta kasvatetaan (100K = 59 $/kk).
3. **Historia ei tule The Odds API:sta kokonaisina kausina.** Kohdennetut pistokokeet ovat mahdollisia, esimerkiksi 1 000 krediitillä noin 100 tilannekuvaa yhdestä sarjasta.
4. **Kevyt profiili on tarkoitettu vain lajeille, joilla ei ole A-luokkaa.** Niistä ei käynnisty A-otteluiden tiheää seurantaa, joten paper-watch ei kuluta niihin krediittejä.

Isompi tilaus (100K) poistaisi kiintiön pullonkaulan ja mahdollistaisi The Odds API -historian käytön validointiin. Se on liiketoimintapäätös sinulle, ei tekninen edellytys vaiheille 1–2.

---

## 4. Lajikohtaiset mallit

Kaikille lajeille yhteinen periaate, sama kuin moottorissa nyt:
- Ennuste = marginaalista puhdistettu **markkina** (terävä viite, jos saatavilla) yhdistettynä **lajin omaan tilastomalliin** painolla w.
- Paino ja kalibrointi sovitetaan historiallisesti log lossilla.
- Jos malli ei paranna markkinaa otoksen ulkopuolella, w = 0 ja analyysi kertoo sen suoraan.
- Jalkapallon Poissonia, Eloa ja 1X2-rakennetta ei käytetä muissa lajeissa sellaisenaan.

### 4.1 Jääkiekko (NHL, Liiga, SHL, Allsvenskan)

- **Malli:** maalimäärien Poisson (tai negatiivinen binomi, jos hajonta on suuri) koti- ja vierasjoukkueelle. Hyökkäys- ja puolustusvahvuudet aikapainotettuina ja kutistettuina sarjan keskiarvoon.
  - Pohjana laukaukset ja maalipaikat (NHL: laukaukset ja xG). Pelkät maalit ovat liian kohinaisia.
- **Maalivahti:** aloittavan maalivahdin torjuntaprosentti suhteessa odotettuun (NHL: ESPN:n todennäköinen aloittaja; Liiga: kokoonpano). Varmistamaton maalivahti lisää epävarmuutta.
- **Muut tekijät:** kotietu (sovitetaan), väsymys (peli eilen, matkustus), vire korkeintaan pienellä painolla, ylivoima ja alivoima, kun dataa on.
- **Varsinainen peliaika vs. jatkoaika:** 3-tie-markkina (varsinainen peliaika) suoraan maalijakaumasta. 2-tie (jatkoaika mukaan) erillisellä jatkoaika- ja voittomallilla (tasapelin todennäköisyys × noin 50/50, kotietu jatkoajalla).
- **Markkinat:** voittaja (2- ja 3-tie), yli/alle (maalit), tasoitus (±1,5), erämarkkinat Poissonin jakamisesta eriin (vasta validoinnin jälkeen), pelaajien maalit ja pisteet (NHL: pelaajan laukausosuus × joukkueen odotetut maalit; data api-web.nhle.com).
- **Data nyt:** NHL hyvä, Liiga kohtalainen (ottelut, pelaajat). SHL:n lähde selvitettävä.

### 4.2 Koripallo (NBA, EuroLeague)

- **Malli:** pistemäärien normaalijakauma.
  - Odotettu marginaali = (hyökkäystehokkuus − vastustajan puolustustehokkuus) × pelitahti / 100, mukaan kotietu.
  - Odotettu kokonaispistemäärä = pelitahti × tehokkuudet.
  - Hajonta sovitetaan historiasta (NBA noin 12–13 pistettä marginaalissa) **[sovitettava dataan]**.
- **Tekijät:** kokoonpanot ja poissaolot. Pelaajan arvo pelaajakohtaisena vaikutuksena (esim. +/- tai minuutit × tehokkuus); ilman lähdettä vain "avainpelaaja poissa" -lippu ja epävarmuuden kasvu. Väsymys (back-to-back, matkat), pelitahti.
- **Markkinat:** voittaja, tasoitus ja yli/alle samasta jakaumasta. Neljännekset ja puoliajat skaalattuna. Pelaajapisteet vasta, kun pelaajadataa on.
- **Data nyt:** ESPN poissaolot ja peliohjelma. Tehokkuustilastojen ilmainen lähde on selvitettävä: ESPN:n otteluraportit ovat ehdokas, ja niistä voi laskea kaiken itse.

### 4.3 Tennis (ATP, WTA)

- **Malli:** pelaajien syöttö- ja palautuspisteiden voittotodennäköisyydet alustakohtaisesti. Niistä Markovin ketjulla pelin, erän ja ottelun voittotodennäköisyys (best-of-3 tai best-of-5).
  - Rinnalla alustakohtainen Elo, joka on tenniksessä tunnetusti vahva perusmalli.
- **Tekijät:** alusta, viimeaikaiset ottelut (väsymys, turnauksen kierros), keskinäiset ottelut pienellä painolla (otos pieni), vetäytymisriski (eri tavoin eri vedonvälittäjillä).
- **Markkinat:** ottelun voittaja, erätasoitus ja erien määrä, pelien yli/alle, ensimmäisen erän voittaja. Kaikki samasta Markovin mallista.
- **Rajaus:** vain ATP- ja WTA-pääsarjat (ja Challenger, jos dataa riittää). ITF-otteluita ei analysoida.

### 4.4 NFL

- **Malli:** pistemarginaali normaalijakaumana. Joukkueiden hyökkäys- ja puolustusteho (EPA per peli, nflverse-pelikohtainen data **[tarkistamatta: saatavuus ja lisenssi]**), pelinrakentajan vaikutus erikseen, kotietu (pieni, sovitetaan), lepo (bye-viikko).
- **Markkinat:** tasoitus ja yli/alle ensin, koska historiallinen linja on saatavilla `games.csv`:stä vuodesta 2006. Voittaja marginaalijakaumasta. Pelaajamarkkinat eivät ole pelattavissa Suomesta The Odds API:n kautta.
- **Otoskoko:** 272 runkosarjaottelua vuodessa. Validointiin tarvitaan useita kausia.

### 4.5 MLB

- **Malli:** juoksujen Poisson tai negatiivinen binomi. Aloittavan syöttäjän taso (esim. FIP), vaihtosyöttäjät, lyöjien taso, kenttätekijä, sää (tuuli).
- **Markkinat:** voittaja, run line (±1,5), yli/alle, viisi ensimmäistä vuoroparia (aloittaja dominoi).
- **Ajoitus:** kausi alkaa huhtikuussa. Toteutus aikaisintaan kevään 2027 aikana, ja historialliset kertoimet on ensin ratkaistava.

### 4.6 Lentopallo

- **Malli (mahdollinen):** eräpisteiden voittotodennäköisyys → erä- ja ottelutodennäköisyys samalla periaatteella kuin tenniksessä.
- **Este:** ei tilastolähdettä eikä kerroinhistoriaa. Kambin tarjonta on kapea (CEV, Mestaruusliiga).
- **Suositus:** vain kerroinvertailu ja oma kerroinarkisto, ei analyysiluokitusta.

### 4.7 E-urheilu (CS2, LoL, Dota 2)

- **Malli (mahdollinen):** joukkueiden Elo tai Glicko karttakohtaisesti (CS2), patch-kohtainen vahvuus (LoL, Dota), kokoonpanomuutokset.
- **Este:** ei kerroinlähdettä nykyisissä integraatioissa. Kambi-haku suodattaa e-urheilun pois tarkoituksella, koska joukossa on virtuaaliotteluita. Tarvitaan sekä kerroin- että tilastolähde (esim. PandaScore, maksullinen **[tarkistamatta]**).
- **Suositus:** ei toteuteta ennen kuin kerroinlähde on päätetty.

### 4.8 Pelaajamarkkinat yleisesti

Tehdään vain lajeissa ja sarjoissa, joissa on pelaajakohtainen data sekä Kambin tai Veikkauksen hinnat (NHL, Liiga, NBA, isot jalkapallosarjat; `api/props.js` kattaa jo osan).

Ilman pelaajakohtaista historiallista kerrointa näitä ei voi validoida markkinaa vastaan. Ne näytetään aina tilassa "kokeellinen" ja voivat olla korkeintaan B-luokkaa, kunnes oma arkisto riittää.

---

## 5. Historiallinen validointi (yhteinen kehys kaikille lajeille)

### 5.1 Testirunko

Yleistetään `scripts/backtest.js` kehykseksi, johon kukin laji tuo kolme osaa:
1. **Datalataaja:** ottelut, tulokset, ennen ottelua tiedossa olleet tilastot, avauskertoimet, sulkukertoimet.
2. **Malli:** `ratings(matches, at)`, joka käyttää vain päivää at edeltäviä otteluita.
3. **Markkinamuunnos:** voittaja, tasoitus, yli/alle samasta ennusteesta.

Säännöt (samat kuin jalkapallossa nyt):
- **Walk-forward:** parametrit, paino w ja kalibrointi T sovitetaan vain testikautta edeltävillä kausilla.
- **Markkinasyöte on avauskerroin** (tai ensimmäinen tallennettu). Sulkukerrointa käytetään vain CLV:hen ja vertailuun.
- **Valinta tehdään log lossilla**, ei tuotolla.
- **Raportoidaan:**
  - log loss ja Brier score (markkina avaus, markkina sulku, malli, yhdistelmä)
  - kalibrointi todennäköisyysluokittain
  - ROI ja CLV luokittain, 95 %:n luottamusväli bootstrapilla
  - osuus, jossa sulkukerroin voitettiin
  - kausittaiset tulokset
- **Raportti kertoo suoraan, jos malli ei päihitä markkinaa.** Silloin w = 0, eikä mallia esitetä "analyysina", joka tietäisi markkinaa enemmän.

### 5.2 Otoskoko ja tilastollinen voima

ROI:n keskivirhe 1 yksikön panoksilla kertoimella noin 2,0 on noin 1/√n. 1 000 vedolla 95 %:n luottamusväli on noin ±6 %-yksikköä ja 2 500 vedolla noin ±4 %-yksikköä. Yhden sarjan yksi kausi ei siksi koskaan riitä osoittamaan ROI-etua.

Ensisijaiset mittarit ovat siksi:
- log loss ja Brier markkinaa vastaan
- CLV (paljon pienempi vaihtelu)

ROI raportoidaan, mutta sillä ei hyväksytä mitään.

### 5.3 Validointitasot (näkyvät käyttöliittymässä)

| Taso | Ehto | Mitä sovellus näyttää | Suurin luokka |
|---|---|---|---|
| 0 Ei analyysia | Ei mallia tai dataa | Vain kerroinvertailu, marginaalista puhdistettu markkinatodennäköisyys | – |
| 1 Kokeellinen | Malli olemassa, ei historiallista testiä | "Kokeellinen", leveä epävarmuus | B |
| 2 Testattu, ei etua | Testi tehty, malli ei paranna markkinaa (w = 0) | "Validoitu: malli ei päihitä markkinaa" | B |
| 3 Validoitu | Ks. ehdot alla | "Validoitu", testin luvut näkyvissä | A mahdollinen lajin omilla rajoilla |

Tason 3 ehdot, kaikki samassa lajissa ja markkinassa, otoksen ulkopuolella:
- vähintään 2 testikautta
- yhdistelmän log loss avausmarkkinaa parempi, ja parannus säilyy bootstrap-väleillä
- kalibrointivirhe ≤ 3,5 %-yks. jokaisessa riittävän suuressa todennäköisyysluokassa
- luokittain CLV > 0 luottamusvälin alarajalla

**Lajin A/B-rajat** (minimietu, kerroinväli, vedonvälittäjämäärä, kattavuus) johdetaan lajin omasta testistä ja hyväksytetään sinulla erikseen. Jalkapallon rajoja ei kopioida.

### 5.4 Oma kerroinarkisto

Kerätään taustahaussa jo haettavista ilmaisista lähteistä jokaisesta ottelusta, markkinasta ja vedonvälittäjästä:
- ensimmäinen havainto (avaus)
- viimeinen havainto ennen alkua (sulku, havaintoaika kirjataan)
- muutama välihavainto muutoksen mukaan

Tulokset haetaan jo ESPN:stä ja Liigasta (`python/sure.py`). Tallennuspaikka päätetään vaiheessa 1. Kaksi vaihtoehtoa:
- **Supabase:** helppo hakea, ilmaisen tason 500 Mt riittää arviolta 6–12 kuukaudeksi pelkillä avaus- ja sulkuriveillä.
- **Pakatut päivätiedostot GitHubin data-haaraan tai julkaisuliitteisiin:** halpa, mutta hitaampi analysoida.

---

## 6. Yhtenäinen käyttöliittymä

Nykyinen etusivu (A/B/C-taulut) laajennetaan, ei korvata:
1. **Lajivalinta** (Kaikki, Jalkapallo, Jääkiekko, Koripallo, Tennis, NFL, MLB, Lentopallo) ja sarjasuodatin. Lajikohtainen sarjalista tulee yhteisestä lajikoodistosta.
2. **Jokaisella rivillä ja ottelusivulla:**
   - todennäköisyys
   - reilu kerroin
   - paras kerroin (vedonvälittäjä)
   - odotusarvo
   - epävarmuusväli
   - datan kattavuus lajin omalla kohdelistalla
3. **Validointimerkki jokaisessa analyysissa:** "Validoitu", "Testattu – ei etua markkinaan", "Kokeellinen" tai "Vain kerroinvertailu". Merkin takaa näkyvät lajin testitulokset: otos, log loss vs. markkina, CLV, ROI luottamusväleineen.
4. **Historia-sivulle lajikohtaiset tilastot:**
   - ehdotukset, osumat, CLV, kalibrointi lajeittain
   - kerroinarkiston kattavuus (montako ottelua, mistä lähteistä)
5. **A-luokka näkyy vain lajeissa, joilla on taso 3.** Muissa lajeissa A-taulukossa lukee, ettei laji ole vielä validoitu, eikä tyhjä taulu näytä siltä, ettei kohteita löytynyt.

---

## 7. Vaiheittainen toteutussuunnitelma

Jokainen vaihe tehdään omaan haaraansa ja pull requestiin. Tuotantoon vaikuttavat kohdat (moottori, luokitus, taustahaun kutsumäärät) hyväksytetään sinulla erikseen ennen mergeä.

**Vaihe 1 – Perusta ja datan keruu.** Ei vaikutusta luokituksiin. Ei The Odds API -lisäkuluja.
1. Lajikoodisto (`lib/sports.js`): lähteiden lajit ja sarjat yhteen nimistöön, testit.
2. Oma kerroinarkisto (avaus, sulku ja muutokset) ilmaisista lähteistä kaikille lajeille sekä tulosten liittäminen. Tallennuspaikka sovitaan sinun kanssasi.
3. Ilmaisten historialähteiden tarkistus GitHub Actionsissa (tennis-data, nflverse, NHL-rajapinta, MoneyPuck, sportsbookreviewsonline, EuroLeague, OpenDota, Oracle's Elixir) ja raportti: kaudet, sarakkeet, avaus vai sulku, ehdot.
4. Uuden The Odds API -ajastuksen todellisen kulutuksen seuranta 2–3 viikkoa. Sen jälkeen päätös mahdollisista kevyistä lisäsarjoista.

**Vaihe 2 – Yleinen validointirunko.**
1. `scripts/backtest.js` → lajiriippumaton runko. Jalkapallon tulosten pitää pysyä täsmälleen samoina (regressiotesti nykyistä `stats/backtest.json`:ia vastaan).
2. Raporttimuoto lajeittain (`stats/backtest_<laji>.json` + yhteenveto).

**Vaihe 3 – Ensimmäiset lajit** (malli + testi, tulos raportoidaan ennen kuin mitään näytetään validoituna):
1. NHL: voittaja (2- ja 3-tie), yli/alle, tasoitus. NHL-rajapinnan historia + kertoimet (ilmainen arkisto, jos tarkistus menee läpi; muuten oman arkiston kertyminen).
2. NFL: tasoitus ja yli/alle (nflverse-linjat).
3. Tennis ATP/WTA: voittaja, erät, pelit (tennis-data, jos tarkistus menee läpi).

**Vaihe 4 – Käyttöliittymä.**
- lajivalinta ja sarjasuodatin
- validointimerkit
- lajikohtainen kattavuuslista
- Historia-sivun lajitilastot

Moottorin muutokset (lajikohtaiset kattavuuskohteet ja rajasarjat, Kambi-operaattoreiden laskeminen yhdeksi) hyväksytetään erikseen.

**Vaihe 5 – Lisälajit.** NBA (tilastolähde ratkaistava), Liiga ja SHL (oma arkisto + kevyt The Odds API -haku, jos kiintiö sallii), EuroLeague, MLB (kauden alku), pelaajamarkkinat NHL ja Liiga.

**Vaihe 6 – Vain uusilla lähteillä:** lentopallo, e-urheilu.

---

## 8. Mitkä lajit voi toteuttaa laadukkaasti

| Laji | Kertoimet nyt | Tilastot | Historia validointiin | Arvio |
|---|---|---|---|---|
| NHL | Kambi, Polymarket/Kalshi, Pinnacle (The Odds API) | Erinomainen (virallinen rajapinta) | Tilastot kyllä. Kertoimet: arkisto tarkistettava tai oma arkisto | **Toteutettavissa** |
| NFL | Kambi, Polymarket/Kalshi | nflverse (tarkistettava) | Linjat vuodesta 2006 | **Toteutettavissa** (tasoitus, yli/alle) |
| Tennis ATP/WTA | Kambi, Matchbook, Polymarket | tennis-data / Sackmann (tarkistettava) | Kertoimet tennis-datassa (tarkistettava) | **Toteutettavissa, jos tarkistus menee läpi** |
| NBA | Kambi, Polymarket/Kalshi, Pinnacle | ESPN, tehokkuusdatan lähde avoin | Kertoimet: oma arkisto tai maksullinen | **Osittain**, tilastolähde ratkaistava |
| Liiga, SHL | Kambi, Veikkaus | liiga.fi, SHL avoin | Ei ilmaista kerroinhistoriaa | **Kokeellinen**, kunnes oma arkisto kertyy |
| EuroLeague | Polymarket/Kalshi | Virallinen rajapinta (tarkistettava) | Ei ilmaista | **Kokeellinen** |
| MLB | (kausi alkaa huhtikuussa) | statsapi (ehdot tarkistettava) | Ei ilmaista | **Myöhemmin** |
| Lentopallo | Kambi (kapea) | Ei | Ei | **Vaatii uuden lähteen** |
| E-urheilu | Ei | OpenDota/Oracle's Elixir (tarkistettava) | Ei | **Vaatii uuden kerroinlähteen** |

---

## 9. Päätökset

Tehty 9.12.2026 (hyväksytty):
- **Kambin operaattorit yhdeksi hinnoittelijaksi** (`lib/engine.js` `family`, sama sääntö `index.html` VALUE ja `python/value.py`). Kambi-perheeseen kuuluvat kambi_ub, kambi_paf ja kambi_leo sekä The Odds API:n unibet_- ja leovegas_-alkuiset avaimet. Konsensus ja vedonvälittäjien määrä lasketaan perheittäin. Paras kerroin valitaan edelleen jokaisesta erikseen.
- **Lajikohtaiset kattavuuskohteet ja A-säännöt** (`ENGINE.SPORT`). Jalkapallon kohteet ja rajat ovat ennallaan. Muilla lajeilla on omat kattavuuskohteet (esim. jääkiekossa maalivahti, ei xG:tä), eikä niillä ole A-luokkaa ennen lajin omaa validointia.
- **Kerroinarkisto** tallennetaan Supabaseen. Ulkoisten lähteiden tarkistus tehdään Actionsissa. Uusiin lajeihin ei käytetä The Odds API -krediittejä.

Alkuperäinen päätöslista:

1. **Oman kerroinarkiston tallennuspaikka:** Supabase (helppo) vai pakatut tiedostot (halpa).
2. **Saako vaiheen 1 Actions-työnkulku hakea tarkistusta varten ulkoisia lähteitä?** Haut ovat vain luku -tyyppisiä ja ilmaisia.
3. **Hyväksytkö, että lisäsarjojen The Odds API -haut päätetään vasta 2–3 viikon todellisen kulutuksen jälkeen**, vai harkitsetko tilauksen kasvattamista (100K, 59 $/kk)?
4. **Moottorikorjaukset erillisinä hyväksyntöinä:**
   - Kambin kolme operaattoria lasketaan yhdeksi vedonvälittäjäksi. Koskee myös jalkapalloa ja voi muuttaa nykyisiä luokkia.
   - Lajikohtaiset kattavuuskohteet ja rajasarjat.
