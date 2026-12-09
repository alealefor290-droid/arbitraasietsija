# Analyysimoottorin luotettavuuden validointi

Ajettu 9.12.2026. Skripti: `node scripts/validate.js --dir .bt-data` (raakatulokset: `stats/validation.json`).
Alkuperäinen testi (`stats/backtest.json`, `scripts/backtest.js`) on jätetty ennalleen vertailua varten.

Moottoria, A-luokan rajoja ja mallin parametreja ei muutettu. Validointi ajaa saman walk-forward-putken kuin alkuperäinen testi
ja tarkistaa ensin, että se tuottaa täsmälleen samat 439 A-luokan 1X2-vetoa (ROI +4,56 %, CLV +4,39 %). Vasta sen jälkeen ajetaan lisätestit.

Data: football-data.co.uk, 8 sarjaa, testikaudet 2023/24–2026/27 (2026/27 kesken, 1 134 ottelua). Panos on 1 yksikkö per veto.
ROI:n väli on 95 %:n normaaliväli; bootstrap-väli (10 000 otosta) on käytännössä sama. p on yksisuuntainen testi sille, että ROI > 0.

---

## Yhteenveto

| Kysymys | Vastaus |
| --- | --- |
| Onko A-luokan strategialla riittävästi näyttöä? | **Ei.** ROI +4,6 % [−7,3 %, +16,5 %], p = 0,23. Kun käytetään yhden vedonvälittäjän todellisia kertoimia, tulos muuttuu negatiiviseksi (bet365: −3,4 %, CLV −3,4 %). |
| Mikä on luotettavaa? | Ajallinen erottelu (vuototesti läpäisty). 1X2-kalibrointi pääosin (ennuste on käytännössä Pinnaclen avauslinja). Max-kertoimen CLV on positiivinen, ja CLV ennustaa tuottoa. |
| Mikä voi olla sattumaa? | A-luokan positiivinen ROI: se nojaa Serie A:han ja muutamaan isoon voittoon. Myös B-luokan p = 0,011 ja yksittäisten sarjojen tai kausien hyvät tulokset. |
| Mikä estää kaupallisen käytön? | Etu syntyy Max-kertoimesta, jota kukaan ei todellisuudessa saa. Tilastomallin paino on 0. Epävarmuusvälit ovat noin kaksi kertaa liian kapeat. A-kriteereitä ei ole testattu koskemattomalla datalla. Otos on liian pieni. |

---

## 1. Realistinen kerrointesti

Alkuperäinen testi hinnoittelee vedon sarakkeella **Max**. Se on suurin kerroin, jonka *jokin* vedonvälittäjä tarjosi keräyshetkellä.
Max on eri vedonvälittäjien poimittujen hintojen yhdistelmä, ei yksi saatavilla ollut kerroin:

- Max on keskimäärin **8,1 % suurempi kuin bet365** samoissa A-kohteissa (mediaani 6,7 %, 90. persentiili 12,2 %).
- Kaudella 2023/24 **18 %:ssa otteluista** Max-kertoimet muodostavat arbitraasin (marginaali < 0). Tämä viittaa vanhentuneisiin hintoihin tai virheellisiin poikkeamiin.

### a) Samat 439 A-vetoa yhden vedonvälittäjän kertoimella

| Hinta | Vetoja | Keskikerroin | ROI (95 % väli) | CLV | Voittaa loppukertoimen | Yhä +EV moottorin mukaan |
| --- | --- | --- | --- | --- | --- | --- |
| **Max (alkuperäinen)** | 439 | 2,62 | **+4,6 %** (−7,3…+16,5) | **+4,39 %** | 74 % | 439 |
| bet365 | 439 | 2,42 | **−3,4 %** (−14,3…+7,5) | **−3,35 %** (−3,95…−2,76) | 28 % | 83 |
| bwin | 361 | 2,46 | −3,2 % (−15,4…+9,0) | −2,31 % | 37 % | 133 |
| William Hill | 287 | 2,46 | −3,6 % (−17,3…+10,1) | −3,27 % | 32 % | 97 |
| Pinnacle | 382 | 2,41 | −4,2 % (−15,8…+7,4) | −3,89 % | 24 % | 2 |
| Betfair-pörssi (2 % komissio) | 315 | 2,31 | −4,1 % (−16,3…+8,0) | −1,79 % | 45 % | 167 |

**ROI laskee 6,0–8,0 %-yksikköä** (samoissa vedoissa Max-hinnalla vs. yhden vedonvälittäjän hinnalla; bet365: +4,6 % → −3,4 %), kun hinta otetaan yhdeltä vedonvälittäjältä. Samalla CLV kääntyy negatiiviseksi.
Positiivinen CLV ei siis kerro hyvästä kohteiden valinnasta, vaan kertoimesta, jota ei todellisuudessa olisi saanut.

### b) Koko luokitus uudelleen yhden vedonvälittäjän kertoimilla (1X2)

| Pelattava kerroin | A-vetoja | A ROI | A CLV (95 % väli) | B-vetoja | B ROI | B CLV |
| --- | --- | --- | --- | --- | --- | --- |
| Max (alkuperäinen) | 439 | +4,6 % | +4,39 % (+3,35…+5,43) | 2 823 | +5,0 % | +1,29 % |
| bet365 | **31** | −16,7 % (−66,6…+33,2) | +1,57 % (−0,63…+3,76) | 209 | −0,6 % | −0,25 % |
| bwin | 36 | +7,9 % (−26,9…+42,7) | +4,02 % (+1,79…+6,26) | 417 | +2,7 % | +0,77 % |
| William Hill (vain 2023–25) | 10 | −21,4 % | +1,76 % | 168 | −6,3 % | +0,43 % |
| Pinnacle | 0 | – | – | 0 | – | – |
| Betfair-pörssi (2024–) | 66 | +10,8 % (−21,8…+43,5) | +2,20 % (+0,21…+4,20) | 947 | −3,3 % | −0,47 % |

Yhden vedonvälittäjän kertoimilla A-vetoja syntyy vain noin 3–20 kaudessa (8 sarjaa yhteensä). ROI-väli on niin leveä, ettei siitä voi päätellä mitään.
Ainoa varovaisen myönteinen havainto: bwinin 36 A-vetoa voittivat loppukertoimen keskimäärin +4,0 % (väli ei sisällä nollaa). Otos on pieni, eikä havaintoa ole ennalta määritelty.
Pinnaclea vastaan moottori ei löydä yhtään vetoa, mikä on johdonmukaista: lopullinen todennäköisyys on käytännössä Pinnaclen oma hinta.

---

## 2. Ajallinen validointi

**Rakenne** (jokainen testikausi opetetaan vain aiemmilla kausilla):

| Testikausi | Opetuskaudet | Opetuksen viimeinen ottelu | Testin ensimmäinen ottelu |
| --- | --- | --- | --- |
| 2023/24 | 2021/22–2022/23 | 4.6.2023 | 4.8.2023 |
| 2024/25 | 2021/22–2023/24 | 2.6.2024 | 9.8.2024 |
| 2025/26 | 2021/22–2024/25 | 25.5.2025 | 8.8.2025 |
| 2026/27 | 2021/22–2025/26 | 24.5.2026 | 7.8.2026 |

**Vuototesti:** kaikki tiedot 1.7.2025 alkaen (tulokset, laukaukset, avaus- ja loppukertoimet) korvattiin satunnaisilla, ja koko putki ajettiin uudelleen.
Kausien 2023/24–2024/25 11 664 ennustetta, sovitetut parametrit ja kaikki 6 868 vetoa (A, B ja C) pysyivät **bitilleen samoina**.
Sekoitetun jakson vedot muuttuivat, joten testi todella mittaa jotain. Mallin laskentaan ei siis vuoda tulevaisuuden tietoa.

**Testijakson käyttö kriteerien valintaan:** tämä **ei toteudu täysin**, eikä sitä voi jälkikäteen korjata.
A-luokan rajat (`lib/engine.js`, `CFG`) on lisätty samassa muutoksessa kuin testitulokset, ja yksi sääntö on valittu suoraan testijakson perusteella.
Koodin kommentin mukaan `model_against` ei ole A-luokan este, koska *flagStudy* (kaikki testikaudet) ei näyttänyt sen heikentävän CLV:tä.
Koskematonta testijaksoa ei siksi ole. Validoinnissa rajoihin ei koskettu.

### Tulokset kausittain (1X2, Max-hinta)

| Kausi | Log loss: markkina / malli / yhdistelmä / loppukerroin | A: vetoja, ROI (väli), CLV | B: vetoja, ROI, CLV | A bet365-hinnalla |
| --- | --- | --- | --- | --- |
| 2023/24 | 0,9571 / 0,9782 / 0,9570 / 0,9508 | 124, **+11,4 %** (−14,4…+37,1), +3,6 % | 1 038, +3,1 %, +1,8 % | 6 vetoa, +26 % |
| 2024/25 | 0,9698 / 0,9842 / 0,9698 / 0,9666 | 216, **−1,6 %** (−16,6…+13,3), +3,1 % | 1 241, +5,5 %, +0,8 % | 12 vetoa, −16 % |
| 2025/26 | 0,9822 / 0,9973 / 0,9822 / 0,9812 | 69, **+7,0 %** (−24,7…+38,7), +6,9 % | 409, +3,3 %, +1,3 % | 7 vetoa, −11 % |
| 2026/27 (kesken) | 0,9818 / 0,9918 / 0,9820 / 0,9797 | 30, **+15,4 %** (−31,6…+62,3), +11,7 % | 135, +19,1 %, +1,6 % | 6 vetoa, −68 % |

- Tilastomallin paino `w` sovittui **joka kaudella nollaan**. Malli on joka kaudella markkinaa huonompi (log loss 0,010–0,021 suurempi). Lopullinen todennäköisyys on siis markkinan avauslinja kalibroituna (T = 1,01–1,03).
- Teräväksi viitteeksi on kirjattu Pinnacle, mutta data ei sitä aina sisällä: kaudella 2025/26 Pinnacle on mukana vain puolessa otteluista, ja kaudella 2026/27 viite on kokonaan Betfair-pörssi.
- **Kiinteät parametrit** (sovitus kerran 2021–23, ei päivitystä): A-luokan ROI on **−0,3 %** (328 vetoa; kaudet +11,4 / −5,0 / −10,3 / −12,7 %). Yhtä perusteltu menettelyvalinta muuttaa tulosta noin 5 %-yksikköä, mikä kertoo tuloksen herkkyydestä.

---

## 3. A-luokan 439 1X2-vetoa

**Yhteensä:** 201 voittoa, 238 tappiota, osumatarkkuus 45,8 % (moottorin odotus 46,3 %), keskikerroin 2,62, tulos +20,0 yksikköä.
ROI on **+4,6 %** (95 % väli −7,3…+16,5 %; bootstrap −7,2…+16,5 %; p = 0,23).
CLV on +4,39 % (väli +3,35…+5,43 %), ja 74 % vedoista voittaa loppukertoimen.
Moottori lupasi keskimäärin EV +6,0 % ja alarajalla +2,5 %.

### Sarjoittain

| Sarja | Vetoja | V/T | ROI (95 % väli) | CLV | Ilman tätä sarjaa ROI |
| --- | --- | --- | --- | --- | --- |
| Serie A | 85 | 43/42 | **+31,7 %** (+1,0…+62,5), p = 0,021 | +6,0 % | **−2,0 %** |
| Premier League | 57 | 30/27 | +15,9 % (−17,9…+49,7) | +7,5 % | +2,9 % |
| Championship | 67 | 28/39 | +9,0 % (−23,9…+41,9) | +4,3 % | +3,8 % |
| Bundesliga | 39 | 19/20 | +1,1 % (−37,2…+39,4) | +5,2 % | +4,9 % |
| Primeira Liga | 37 | 16/21 | −0,1 % (−40,3…+40,1) | −0,1 % | +5,0 % |
| La Liga | 75 | 31/44 | −9,8 % (−37,1…+17,6) | +4,0 % | +7,5 % |
| Ligue 1 | 60 | 26/34 | −15,8 % (−42,4…+10,9) | +3,3 % | +7,8 % |
| Eredivisie | 19 | 8/11 | −29,8 % (−68,4…+8,7) | +0,6 % | +6,1 % |

### Todennäköisyysluokittain

| Luokka | Vetoja | Ennuste | Toteuma | ROI | CLV |
| --- | --- | --- | --- | --- | --- |
| 10–20 % | 5 | 18,7 % | 0 % | −100 % | +6,6 % |
| 20–30 % | 86 | 27,7 % | 23,3 % | −11,1 % | +3,5 % |
| 30–40 % | 105 | 32,9 % | 35,2 % | +14,3 % | +5,4 % |
| 40–50 % | 48 | 45,4 % | 52,1 % | +24,0 % | +5,5 % |
| 50–60 % | 90 | 55,0 % | 57,8 % | +10,3 % | +3,0 % |
| 60–70 % | 62 | 65,3 % | 58,1 % | −3,0 % | +6,3 % |
| 70–80 % | 39 | 73,8 % | 74,4 % | +5,1 % | +2,9 % |
| 80–100 % | 4 | 83,2 % | 50 % | – | – |

Lopputuloksittain: koti +2,5 % (185 vetoa), **tasapeli −7,1 %** (140), vieras +22,3 % (114; p = 0,028).

### Onko yksittäinen sarja tai kausi vastuussa tuloksesta?

- **Kyllä, Serie A.** Ilman sitä ROI on −2,0 %. Serie A:n p = 0,021 on yksi kahdeksasta testatusta sarjasta; monivertailukorjattuna (Bonferroni ×8) p ≈ 0,17. Serie A:ssa osumatarkkuus ylitti moottorin oman odotuksen 8 %-yksiköllä (50,6 % vs. 42,5 %), mutta CLV (+6,0 %) on samaa tasoa kuin muissa sarjoissa. Ero selittyy siis tuurilla, ei paremmalla hinnalla.
- **Muutama iso voitto:** kun viisi suurinta voittoa poistetaan, ROI on +0,6 %; kymmenen poistamalla −2,6 % ja kaksikymmentä poistamalla −8,8 %.
- **Kaudet:** mikään yksittäinen kausi ei yksin selitä tulosta. Pois jättäminen antaa +1,9…+10,6 %. Suurin kausi (2024/25, 216 vetoa) on kuitenkin negatiivinen.
- Moottorin odottama voittojen määrä on 203,1, loppukertoimella 199,9 ja toteutunut 201. Valinta ei siis löydä todennäköisyyksiä, jotka markkina olisi arvioinut väärin. Tulos syntyy kertoimen tasosta (Max).

---

## 4. Kalibrointi

Kaikki testikausien 1X2-ennusteet (9 882 ottelua × 3 lopputulosta):

| Luokka | n | Ennuste | Toteuma (95 % väli) | z |
| --- | --- | --- | --- | --- |
| 50–60 % | 2 229 | 54,9 % | 53,4 % (51,4…55,5) | −1,4 |
| 60–70 % | 1 408 | 64,6 % | **61,9 %** (59,4…64,4) | **−2,1** |
| 70–80 % | 922 | 74,4 % | 76,6 % (73,7…79,2) | +1,5 |
| 80–90 % | 445 | 84,0 % | 84,9 % (81,3…88,0) | +0,6 |
| (0–10 %) | 1 291 | 7,0 % | 5,5 % | −2,1 |

- **1X2:** Brier 0,5786, log loss 0,9714. Markkinan avauslinja: 0,5783 / 0,9710. Loppukerroin: 0,9671. Tasajakauma: 1,0986. Yhdistelmä ei ole markkinaa parempi. Kahdessa luokassa kymmenestä |z| > 2: 60–70 %:n suosikkeja yliarvioidaan noin 2,7 %-yksikköä.
- **Yli/alle 2,5:** Brier 0,4767, log loss 0,6693, ja kaikki luokat ovat välillä |z| < 2.
- Log loss kausittain: 0,955 / 0,970 / 0,983 / 0,986. Sarjoittain paras on Primeira Liga (0,918) ja heikoin Championship (1,030).
- **A-vedot:** kaikki luokat ovat 95 %:n välin sisällä, mutta luokkien otokset ovat pieniä (39–105 vetoa).

### Epävarmuusvälien kattavuus

Moottori ilmoittaa välin p ± s (yksi keskihajonta, nimellinen kattavuus noin 68 %). Todellista todennäköisyyttä ei voi havaita, joten vertailukohtana käytetään marginaalitonta loppukerrointa.

- Loppukerroin osuu väliin vain **47 %:ssa** tapauksista (29 646 lopputulosta) ja A-vedoissa 49 %:ssa. Nimellinen kattavuus on 68 %.
- Poikkeama (loppukerroin − p) / s on keskihajonnaltaan **1,96** (A-vedoissa 1,99), kun sen pitäisi olla 1. **Välit ovat noin kaksi kertaa liian kapeat.**
- Siksi ehto "EV positiivinen alarajalla" suojaa paljon heikommin kuin sen nimi antaa ymmärtää.
- Täydentävässä ryhmätestissä (200 ennusteen ryhmät) toteuma osui ryhmän keskimääräiseen väliin 53 kertaa 148:sta. Testi on heikko, koska ryhmän otantavaihtelu on samaa suuruusluokkaa kuin väli.

---

## 5. CLV

| Joukko | n | CLV keskiarvo | Mediaani | 10.–90. persentiili | Voittaa loppukertoimen | ROI | ROI − CLV (95 % väli) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1X2 A | 439 | +4,39 % | +4,16 % | −5,0…+11,5 % | 74 % | +4,6 % | +0,2 % (−11,6…+12,0) |
| 1X2 B | 2 823 | +1,29 % | +1,51 % | −5,9…+8,1 % | 62 % | +5,0 % | +3,7 % (−0,6…+7,9) |
| Yli/alle A | 146 | +6,13 % | +3,18 % | −5,2…+23,9 % | 71 % | **−8,1 %** | −14,2 % (−29,3…+0,9) |
| Yli/alle B | 1 019 | +0,96 % | +0,88 % | −6,0…+7,9 % | 59 % | −1,0 % | −1,9 % |
| 1X2 A, bet365-hinta (sama 439) | 439 | **−3,35 %** | | | 28 % | −3,4 % | |
| 1X2 A, bet365-luokitus | 31 | +1,57 % (−0,6…+3,8) | | | 61 % | −16,7 % | |

CLV:n jakauma 1X2 A-vedoissa: alle −10 %: 10, −10…−5 %: 35, −5…0 %: 70, 0…+5 %: 144, +5…+10 %: 118, +10…+20 %: 45, yli +20 %: 17.

**CLV ennustaa tuottoa:** 1X2 A+B -vedot CLV-viidenneksittäin:

| CLV-viidennes | Vetoja | CLV | ROI |
| --- | --- | --- | --- |
| alin | 653 | −7,1 % | −5,5 % |
| 2. | 653 | −0,9 % | +0,3 % |
| 3. | 653 | +1,8 % | +8,6 % |
| 4. | 653 | +4,4 % | +6,3 % |
| ylin | 650 | +10,5 % | +14,8 % |

Yli/alle-vedoissa vastaava sarja on −11,0 / −2,8 / +2,7 / −3,3 / +5,1 %.
Yhden vedon tasolla korrelaatio on pieni (0,12), kuten odottaa voi.

**Sarjoittain (1X2 A):** CLV on positiivinen kuudessa sarjassa (+3,3…+7,5 %). Eredivisiessä se on +0,6 % ja Primeira Ligassa −0,1 %.
**Yli/alle A:** Premier League CLV +18,4 % mutta ROI −19,4 %. Näin suuri CLV ilman tuottoa viittaa siihen, että yli/alle-markkinan Max-sarake sisältää virheellisiä tai vanhentuneita hintoja (Max/bet365-ero: 99. persentiili kaudella 2026/27 on 15,5 %).
**Kausittain (1X2 A):** CLV +3,6 / +3,1 / +6,9 / +11,7 %. Nousu viimeisillä kausilla osuu yhteen sen kanssa, että teräväksi viitteeksi vaihtui Betfair-pörssi.

---

## 6. Johtopäätökset

### Onko A-luokan strategialla riittävästi näyttöä?

**Ei.**
- 439 vedon ROI +4,6 % ei eroa nollasta (p = 0,23).
- Noin 4,6 %:n ROI:n osoittaminen tällä vaihtelulla (keskihajonta noin 1,27 yksikköä vetoa kohti) vaatisi noin **6 000 vetoa** (80 %:n voima, 5 %:n merkitsevyystaso). Yhden vedonvälittäjän kertoimilla A-vetoja syntyy noin 10 kaudessa.
- Ratkaisevaa on, että positiivinen tulos ja positiivinen CLV syntyvät Max-kertoimesta. Yhden vedonvälittäjän todellisilla kertoimilla samat vedot tuottavat noin −3…−4 % ja häviävät loppukertoimelle.

### Tilastollisesti luotettavat tulokset

- Ajallinen erottelu ja vuodottomuus: vuototesti läpäisty bitilleen.
- Max-kertoimella hinnoiteltujen A-vetojen CLV on positiivinen (+4,4 %, väli +3,4…+5,4 %). Saman joukon bet365-hinnalla CLV on negatiivinen (−3,35 %, väli −3,95…−2,76 %). Ero on selvä ja kertoo, mistä etu tulee.
- Tilastomalli on markkinaa heikompi joka kaudella, ja sen paino sovittuu nollaan.
- 1X2- ja yli/alle-kalibrointi on hyvä (lähes Pinnaclen tasoa), mutta ei markkinaa parempi. 60–70 %:n luokan lievä yliarvio on rajatapaus (z = −2,1).
- Epävarmuusvälit ovat liian kapeat (loppukertoimen kattavuus 47 % vs. 68 %).
- CLV:n ja tuoton yhteys 1X2-vedoissa (viidennekset nousevat lähes monotonisesti).

### Mahdollisesti sattumaa

- A-luokan positiivinen ROI: väli sisältää nollan, ja tulos riippuu Serie A:sta ja viidestä isosta voitosta.
- Serie A +31,7 % (p = 0,021, monivertailukorjattuna noin 0,17) ja vierasvoitot +22,3 % (p = 0,028).
- B-luokan 1X2 ROI +5,0 % (p = 0,011): CLV on vain +1,3 %, ja toteutunut tuotto ylittää sen 3,7 %-yksiköllä. Yhden vedonvälittäjän hinnoilla tulos häviää (bet365 −0,6 %, pörssi −3,3 %). Analyysissä on tehty kymmeniä vertailuja, joten yksittäinen p ≈ 0,01 on odotettavissa sattumaltakin. Esimerkiksi C-luokan ("ei suositella") yli/alle-vedot tuottivat alkuperäisessä testissä +4,0 % (väli +0,2…+7,9 %).
- Kausien väliset erot (A: +11 / −2 / +7 / +15 %) ja kauden 2026/27 tulokset (vain 30 A-vetoa).
- bwinin ja Betfairin pienet positiiviset A-tulokset (36 ja 66 vetoa).

### Mikä estää luotettavan kaupallisen käytön

1. **Hinta, jota ei saa.** Testin tuotto edellyttää jokaisessa vedossa kaikkien vedonvälittäjien parasta avauskerrointa. Max on keskimäärin 8 % yhden vedonvälittäjän hintaa parempi ja sisältää virheellisiä tai vanhentuneita hintoja (18 %:ssa otteluista arbitraasi kaudella 2023/24). Todellisilla hinnoilla tulos on negatiivinen.
2. **Ei omaa ennustetta.** Mallin paino on 0. Järjestelmä vertaa hintoja Pinnacleen tai pörssiin eikä tiedä mitään, mitä markkina ei tietäisi. Siitä voi tehdä liiketoimintaa vain, jos hinnat saadaan reaaliajassa ja tilejä on monella vedonvälittäjällä. Juuri tällaisia pelaajia vedonvälittäjät rajoittavat.
3. **Ajoitus ja panosrajat puuttuvat datasta.** Avauskertoimet on kerätty yhdellä hetkellä (yleensä 1–3 päivää ennen ottelua). Hintojen voimassaoloaikaa, panosrajoja ja tilien rajoituksia ei ole mallinnettu.
4. **Valintaharha.** A-rajat on asetettu, kun testijakso oli näkyvissä, ja vähintään yksi sääntö on valittu sen perusteella. Koskematonta testijaksoa ei ole.
5. **Epävarmuus aliarvioitu** noin kaksinkertaisesti, joten "etu säilyy alarajalla" ei suojaa kuten oletetaan.
6. **Otos on liian pieni.** Merkitsevän ROI:n osoittamiseen tarvittaisiin kymmeniä kertoja enemmän todellisilla hinnoilla tehtyjä vetoja.
7. **Viitedata muuttuu.** Pinnacle puuttuu datasta kaudesta 2025/26 alkaen, ja viite vaihtuu Betfair-pörssiin, mikä muuttaa CLV-mittaria. Yli/alle-markkinan A-luokka on negatiivinen (−8,1 %) suuresta CLV:stä huolimatta.
8. **Kattavuus.** Vain jalkapallo (8 sarjaa) on testattu. Muut lajit eivät voi saada A-luokkaa (`validated: false`), mikä on oikein, mutta niistä ei ole näyttöä lainkaan.

### Suositus

- Jäädytä nykyiset A-kriteerit tähän versioon ja kirjaa jatkossa jokainen A-ehdotus etukäteen: aikaleima, vedonvälittäjä, saatavilla ollut kerroin ja panosraja. Seuraa niitä ennalta päätetyn ajan (esim. 500 vetoa) ilman muutoksia. Ensisijainen mittari on CLV yhden todellisen vedonvälittäjän hinnalla, ROI vasta toissijainen.
- Tarkista testissä Max-hinta jatkossa todellista saatavuutta vastaan tai käytä yhden vedonvälittäjän hintaa oletuksena.
