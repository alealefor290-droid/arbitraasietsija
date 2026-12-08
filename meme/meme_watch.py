#!/usr/bin/env python3
"""
Meemikolikkovahti (Solana)

Seuraa DexScreeneristä uusia Solana-tokeneita ja ilmoittaa puhelimeen (sama Web Push kuin
arbitraasihaussa), kun token täyttää kaikki ehdot:

  1. Likviditeetti ja volyymi   – vähimmäislikviditeetti, tunnin volyymi ja kauppamäärä
  2. Huijaustarkistus           – RugCheck: riskipisteet, ei "danger"-riskejä, LP lukittu/poltettu
  3. Sosiaalinen media          – X/Telegram tai verkkosivu
  4. Nopea kasvu                – hinnan nousu ja ostajien enemmistö

Lähteet (ilmaisia, ei avaimia):
  - DexScreener: uusimmat token-profiilit, boostit ja community takeoverit -> ehdokkaat
  - DexScreener /tokens/v1: likviditeetti, volyymi, kaupat, hinnanmuutos, ikä, somelinkit
  - RugCheck /v1/tokens/{mint}/report/summary: riskiarvio

Ehdokkaat pidetään seurannassa watch_hours tuntia, joten token, joka alkaa kasvaa vasta
myöhemmin, huomataan seuraavilla ajoilla. Samasta tokenista ilmoitetaan vain kerran.

Käyttö:
  python3 meme_watch.py                 # yksi kierros (GitHub Actions ajaa tämän)
  python3 meme_watch.py --dry-run       # ei ilmoituksia, tulostaa vain
  python3 meme_watch.py --check MINT    # tarkista yksi token ja näytä miksi se läpäisee/ei läpäise

Tämä EI ole sijoitusneuvo. Valtaosa uusista meemikolikoista menettää arvonsa; ehdot
karsivat ilmeisimmät huijaukset, mutta eivät kaikkia.
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "python"))  # webpush.py

DS = "https://api.dexscreener.com"
RC = "https://api.rugcheck.xyz/v1"
UA = {"User-Agent": "meemikolikkovahti/1.0", "Accept": "application/json"}

DEFAULTS = {
    "watch_hours": 6,              # kuinka kauan ehdokasta seurataan
    "max_pair_age_hours": 24,      # vanhempia pareja ei pidetä uusina julkaisuina
    "min_liquidity_usd": 15000,
    "min_volume_h1_usd": 20000,
    "min_txns_h1": 150,
    "min_buy_ratio_h1": 0.55,      # ostot / (ostot + myynnit)
    "min_price_change_h1": 20,     # %
    "max_price_change_h1": 2000,   # yli tämän = luultavasti jo pumpattu
    "require_social": True,        # X tai Telegram
    "max_rugcheck_score": 40,      # score_normalised 0–100, pienempi parempi
    "min_lp_locked_pct": 80,
    "block_risk_levels": ["danger"],
    "state_file": "meme_state.json"
}


# ================================================================ HTTP

def get_json(url, retries=2):
    for i in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            if e.code == 429 and i < retries:
                time.sleep(3 * (i + 1))
                continue
            if e.code == 404:
                return None
            raise
        except (urllib.error.URLError, TimeoutError):
            if i < retries:
                time.sleep(2)
                continue
            raise


# ================================================================ ehdokkaat

def fetch_candidates():
    """Uusimmat Solana-tokenit DexScreenerin profiileista, boosteista ja takeovereista."""
    mints = set()
    for path in ("/token-profiles/latest/v1", "/token-boosts/latest/v1", "/community-takeovers/latest/v1"):
        try:
            data = get_json(DS + path) or []
        except Exception as e:
            print(f"  {path}: virhe – {e}")
            continue
        if isinstance(data, dict):
            data = [data]
        for it in data:
            if it.get("chainId") == "solana" and it.get("tokenAddress"):
                mints.add(it["tokenAddress"])
    return mints


def fetch_pairs(mints):
    """{mint: paras pari (suurin likviditeetti)} – 30 tokenia per kutsu."""
    best = {}
    mints = list(mints)
    for i in range(0, len(mints), 30):
        chunk = mints[i:i + 30]
        try:
            pairs = get_json(f"{DS}/tokens/v1/solana/{','.join(chunk)}") or []
        except Exception as e:
            print(f"  tokens/v1: virhe – {e}")
            continue
        for p in pairs:
            mint = (p.get("baseToken") or {}).get("address")
            if mint not in chunk:
                continue
            liq = (p.get("liquidity") or {}).get("usd") or 0
            if mint not in best or liq > ((best[mint].get("liquidity") or {}).get("usd") or 0):
                best[mint] = p
        time.sleep(0.3)
    return best


def rugcheck(mint):
    try:
        return get_json(f"{RC}/tokens/{mint}/report/summary")
    except Exception as e:
        print(f"  RugCheck {mint[:8]}…: virhe – {e}")
        return None


# ================================================================ ehdot

def socials_of(pair):
    info = pair.get("info") or {}
    out = {}
    for s in info.get("socials") or []:
        t = (s.get("type") or "").lower()
        if t in ("twitter", "x"):
            out.setdefault("x", s.get("url"))
        elif t == "telegram":
            out.setdefault("telegram", s.get("url"))
    for w in info.get("websites") or []:
        out.setdefault("web", w.get("url"))
    return out


def market_check(pair, cfg, now_ms):
    """Palauttaa (ok, syyt-lista). Halvat tarkistukset ensin, RugCheck vasta näiden jälkeen."""
    why = []
    created = pair.get("pairCreatedAt")
    age_h = (now_ms - created) / 3.6e6 if created else None
    if age_h is None or age_h > cfg["max_pair_age_hours"]:
        why.append(f"ikä {age_h:.0f} h" if age_h is not None else "ikä tuntematon")
    liq = (pair.get("liquidity") or {}).get("usd") or 0
    if liq < cfg["min_liquidity_usd"]:
        why.append(f"likviditeetti {liq:,.0f} $")
    vol = (pair.get("volume") or {}).get("h1") or 0
    if vol < cfg["min_volume_h1_usd"]:
        why.append(f"volyymi 1h {vol:,.0f} $")
    tx = (pair.get("txns") or {}).get("h1") or {}
    buys, sells = tx.get("buys") or 0, tx.get("sells") or 0
    if buys + sells < cfg["min_txns_h1"]:
        why.append(f"kauppoja 1h {buys + sells}")
    elif buys / (buys + sells) < cfg["min_buy_ratio_h1"]:
        why.append(f"ostoja {buys / (buys + sells):.0%}")
    ch = (pair.get("priceChange") or {}).get("h1")
    if ch is None or ch < cfg["min_price_change_h1"]:
        why.append(f"hinta 1h {ch if ch is not None else '?'} %")
    elif ch > cfg["max_price_change_h1"]:
        why.append(f"hinta 1h {ch:.0f} % (jo pumpattu)")
    if cfg["require_social"]:
        s = socials_of(pair)
        if not (s.get("x") or s.get("telegram")):
            why.append("some: ei X/Telegram-tiliä")
    return not why, why


def rug_check(rep, cfg):
    if rep is None:
        return False, ["RugCheck ei vastannut"]
    why = []
    score = rep.get("score_normalised")
    if score is None or score > cfg["max_rugcheck_score"]:
        why.append(f"RugCheck-pisteet {score}")
    bad = [r.get("name", "?") for r in rep.get("risks") or []
           if (r.get("level") or "").lower() in cfg["block_risk_levels"]]
    if bad:
        why.append("riskit: " + ", ".join(bad))
    lp = rep.get("lpLockedPct")
    if lp is None or lp < cfg["min_lp_locked_pct"]:
        why.append(f"LP lukittu {lp:.0f} %" if lp is not None else "LP-lukitus tuntematon")
    return not why, why


# ================================================================ ilmoitus

def fmt_usd(x):
    x = x or 0
    return f"{x / 1e6:.1f} M$" if x >= 1e6 else f"{x / 1e3:.0f} k$" if x >= 1e3 else f"{x:.0f} $"


def notify(pair, rep, dry):
    bt = pair.get("baseToken") or {}
    ch = (pair.get("priceChange") or {}).get("h1") or 0
    liq = (pair.get("liquidity") or {}).get("usd")
    mc = pair.get("marketCap") or pair.get("fdv")
    tx = (pair.get("txns") or {}).get("h1") or {}
    soc = socials_of(pair)
    age_min = (time.time() * 1000 - (pair.get("pairCreatedAt") or 0)) / 60000
    age = f"{age_min:.0f} min" if age_min < 120 else f"{age_min / 60:.1f} h"
    title = f"🐸 ${bt.get('symbol', '?')} +{ch:.0f} % 1h · likv. {fmt_usd(liq)}"
    body = (f"{bt.get('name', '')} · ikä {age}" + (f" · mcap {fmt_usd(mc)}" if mc else "") +
            f"\nOstot/myynnit 1h {tx.get('buys', 0)}/{tx.get('sells', 0)} · RugCheck {rep.get('score_normalised')}/100"
            f" · LP {rep.get('lpLockedPct', 0):.0f} %\n" + " · ".join(n for k, n in (("x", "X"), ("telegram", "Telegram"), ("web", "Web")) if soc.get(k)))
    print(f"\n{title}\n{body}\n{pair.get('url')}")
    if dry:
        return True
    try:
        import webpush
    except ImportError as e:
        print(f"  Push ei käytössä: {e}")
        return False
    subs_raw, priv = os.environ.get("PUSH_SUBSCRIPTION"), os.environ.get("VAPID_PRIVATE_KEY")
    if not (subs_raw and priv):
        print("  PUSH_SUBSCRIPTION / VAPID_PRIVATE_KEY puuttuu – ilmoitusta ei lähetetty")
        return False
    subs, err = webpush.parse_subscriptions(subs_raw)
    if err:
        print("  " + err)
        return False
    payload = {"title": title, "body": body, "tag": "meme-" + bt.get("address", "")[:40],
               "url": pair.get("url") or "/"}
    ok = False
    for s in subs:
        try:
            webpush.send(s, payload, priv, os.environ.get("VAPID_SUBJECT", "https://arbitraasietsija.vercel.app"))
            ok = True
        except Exception as e:
            print(f"  Push-virhe: {e}")
    return ok


# ================================================================ tila

def load_state(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {"watch": {}, "alerted": {}}


def save_state(path, st, now):
    week = 7 * 86400
    st["alerted"] = {k: v for k, v in st["alerted"].items() if now - v < week}
    with open(path, "w", encoding="utf-8") as f:
        json.dump(st, f)


# ================================================================ pääohjelma

def run(cfg, dry=False):
    now = time.time()
    path = os.path.join(HERE, cfg["state_file"])
    st = load_state(path)

    new = fetch_candidates()
    for m in new:
        st["watch"].setdefault(m, now)
    st["watch"] = {m: t for m, t in st["watch"].items()
                   if now - t < cfg["watch_hours"] * 3600 and m not in st["alerted"]}
    print(f"Ehdokkaita: {len(new)} uutta, seurannassa {len(st['watch'])}")

    pairs = fetch_pairs(st["watch"].keys())
    passed_market = []
    reasons = {}
    for mint, pair in pairs.items():
        ok, why = market_check(pair, cfg, now * 1000)
        if ok:
            passed_market.append((mint, pair))
        else:
            for w in why:
                reasons[w.split(" ")[0]] = reasons.get(w.split(" ")[0], 0) + 1
    print(f"Markkinaehdot läpäisi {len(passed_market)} / {len(pairs)}")
    if reasons:
        print("  Yleisimmät hylkäyssyyt: " + ", ".join(f"{k} {v}" for k, v in sorted(reasons.items(), key=lambda x: -x[1])[:5]))

    sent = 0
    for mint, pair in passed_market:
        rep = rugcheck(mint)
        ok, why = rug_check(rep, cfg)
        sym = (pair.get("baseToken") or {}).get("symbol", mint[:6])
        if not ok:
            print(f"  ${sym}: hylätty – {'; '.join(why)}")
            continue
        if notify(pair, rep, dry):
            st["alerted"][mint] = now
            st["watch"].pop(mint, None)
            sent += 1
        time.sleep(0.5)
    print(f"\nIlmoituksia: {sent}")
    if not dry:
        save_state(path, st, now)


def check_one(cfg, mint):
    pair = fetch_pairs([mint]).get(mint)
    if not pair:
        return print("Paria ei löytynyt DexScreeneristä.")
    ok, why = market_check(pair, cfg, time.time() * 1000)
    print("Markkinaehdot:", "OK" if ok else "; ".join(why))
    ok2, why2 = rug_check(rugcheck(mint), cfg)
    print("Huijaustarkistus:", "OK" if ok2 else "; ".join(why2))
    print("Some:", socials_of(pair) or "ei linkkejä")
    print(pair.get("url"))


def main():
    p = argparse.ArgumentParser(description="Meemikolikkovahti (Solana)")
    p.add_argument("--config", default=os.path.join(HERE, "config.json"))
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--check", metavar="MINT")
    a = p.parse_args()
    cfg = dict(DEFAULTS)
    if os.path.exists(a.config):
        with open(a.config, encoding="utf-8") as f:
            cfg.update(json.load(f))
    if a.check:
        return check_one(cfg, a.check)
    run(cfg, a.dry_run)


if __name__ == "__main__":
    main()
