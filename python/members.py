"""Ilmoitusten vastaanottajat: Supabasen käyttäjät omine asetuksineen + vanha PUSH_SUBSCRIPTION-salaisuus.

Käyttäjän asetukset (prefs): {"types": {"arb": true, "value": true, ...}, "minEv": 4, "leagues": ["liiga", ...], "onlyA": false}
onlyA = true: vain A-luokan arvovedot (muut tyypit ohitetaan types-asetuksista riippumatta).
Tyhjä leagues = kaikki sarjat. Vanhentuneet tilaukset (404/410) poistetaan automaattisesti.
"""
import json
import os
import re
import urllib.request

LG_RX = {
    "liiga": r"\bliiga\b|icehockey_liiga", "nhl": r"\bnhl\b", "shl": r"\bshl\b|sweden_hockey",
    "epl": r"^premier league( \(england\))?$|\bepl\b|soccer_epl|valioliiga", "laliga": r"^la ?liga( \(spain\))?$|spain_la_liga",
    "bundesliga": r"^bundesliga( \(germany\))?$|germany_bundesliga$|bundesliiga", "seriea": r"^serie a( \(italy\))?$|italy_serie_a", "ligue1": r"^ligue 1( \(france\))?$|france_ligue_one",
    "ucl": r"champions league|\bucl\b|champs_league|mestarien liiga", "uel": r"europa league|\buel\b|europa_league|eurooppa-liiga",
    "nba": r"\bnba\b", "veikkausliiga": r"veikkausliiga",
}
DEFAULT = {"types": {"arb": True, "value": True, "move": True, "boost": True, "props": True, "meme": True, "goal": True}, "minEv": 4, "leagues": [], "onlyA": False}
_cache = None


def _sb(path, method="GET", body=None):
    url, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    req = urllib.request.Request(f"{url}/rest/v1/{path}", method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"apikey": key, **({} if key.startswith("sb_") else {"Authorization": f"Bearer {key}"}), "Content-Type": "application/json", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        t = r.read().decode()
        return json.loads(t) if t else None


def recipients():
    """[(sub, prefs | None)] – None = vanha salaisuus, saa kaiken."""
    global _cache
    if _cache is not None:
        return _cache
    out, seen = [], set()
    if os.environ.get("SUPABASE_URL") and os.environ.get("SUPABASE_SERVICE_KEY"):
        try:
            for r in _sb("arbit_push_subs?select=endpoint,sub,arbit_users(prefs,name)") or []:
                p = dict(DEFAULT)
                up = ((r.get("arbit_users") or {}).get("prefs")) or {}
                p.update({k: v for k, v in up.items() if v is not None})
                p["types"] = {**DEFAULT["types"], **(up.get("types") or {})}
                out.append((r["sub"], p))
                seen.add(r["endpoint"])
        except Exception as e:
            print(f"  Supabase: tilausten haku epäonnistui ({e})")
    else:
        print("  Supabase: SUPABASE_URL tai SUPABASE_SERVICE_KEY puuttuu GitHubin salaisuuksista")
    raw = os.environ.get("PUSH_SUBSCRIPTION")
    if raw:
        try:
            import webpush
            subs, err = webpush.parse_subscriptions(raw)
            out += [(s, None) for s in subs if s.get("endpoint") not in seen]
        except Exception:
            pass
    _cache = out
    nsb = sum(1 for _, p in out if p is not None)
    print(f"  Ilmoitusten vastaanottajat: {nsb} laitetta Supabasesta, {len(out) - nsb} PUSH_SUBSCRIPTION-salaisuudesta")
    return out


def wants(prefs, kind, league="", ev=None):
    if prefs is None:
        return True
    # "Vain A-luokka": vain analyysimoottorin A-luokan arvovedot (taustahaku lähettää arvovedoista vain A-luokan) ja testi-ilmoitus
    if prefs.get("onlyA") and kind not in ("value", "test"):
        return False
    if not prefs["types"].get(kind, True):
        return False
    if ev is not None and kind in ("value", "props", "move") and ev * 100 < float(prefs.get("minEv") or 0):
        return False
    lgs = prefs.get("leagues") or []
    if lgs and league and kind not in ("meme",):
        lg = str(league).lower()
        if lg in lgs:
            return True
        if not any(re.search(LG_RX[l], lg, re.I) for l in lgs if l in LG_RX):
            return False
    return True


def drop(endpoint):
    try:
        _sb("arbit_push_subs?endpoint=eq." + urllib.request.quote(endpoint, safe=""), method="DELETE")
        print("  Vanhentunut tilaus poistettu")
    except Exception:
        pass


SKIPPED = {}   # asetusten takia ohitetut (lokia varten)


def send(payload, kind, league="", ev=None):
    """Lähettää ilmoituksen kaikille, joiden asetukset sen sallivat. Palauttaa onnistuneiden määrän."""
    priv = os.environ.get("VAPID_PRIVATE_KEY")
    if not priv:
        return 0
    import webpush
    n = 0
    for sub, prefs in recipients():
        if not wants(prefs, kind, league, ev):
            SKIPPED[kind] = SKIPPED.get(kind, 0) + 1
            continue
        try:
            webpush.send(sub, payload, priv, os.environ.get("VAPID_SUBJECT", "https://arbitraasietsija.vercel.app"))
            n += 1
        except Exception as e:
            msg = str(e)
            if prefs is not None and re.search(r"\b(404|410)\b", msg):
                drop(sub.get("endpoint", ""))
            else:
                print(f"  Push-virhe: {msg[:120]}")
    return n
