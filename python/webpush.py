"""
Web Push -ilmoitukset ilman ulkoisia palveluita (RFC 8291 aes128gcm + RFC 8292 VAPID).

Tarvitsee vain cryptography-kirjaston. Ilmoitus menee suoraan puhelimeen asennettuun
Arbitraasietsijä-sovellukseen selaimen push-palvelun (Apple, Google, Mozilla) kautta.

  send(subscription, payload_dict, vapid_private_b64, subject)

subscription on sovelluksen antama JSON: {"endpoint": ..., "keys": {"p256dh": ..., "auth": ...}}
"""

import base64
import hashlib
import hmac
import json
import os
import struct
import time
import urllib.parse
import urllib.request

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def b64d(s):
    s = s.strip()
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def b64e(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _hmac(key, data):
    return hmac.new(key, data, hashlib.sha256).digest()


def _pub_bytes(pub):
    return pub.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def encrypt(plaintext, ua_public, auth_secret, salt=None, as_private=None):
    """aes128gcm-salaus (RFC 8291). Palauttaa koko viestirungon otsakkeineen."""
    salt = salt or os.urandom(16)
    as_private = as_private or ec.generate_private_key(ec.SECP256R1())
    as_public = _pub_bytes(as_private.public_key())
    ua_key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_public)
    ecdh = as_private.exchange(ec.ECDH(), ua_key)

    prk_key = _hmac(auth_secret, ecdh)
    ikm = _hmac(prk_key, b"WebPush: info\x00" + ua_public + as_public + b"\x01")[:32]
    prk = _hmac(salt, ikm)
    cek = _hmac(prk, b"Content-Encoding: aes128gcm\x00\x01")[:16]
    nonce = _hmac(prk, b"Content-Encoding: nonce\x00\x01")[:12]

    ct = AESGCM(cek).encrypt(nonce, plaintext + b"\x02", None)
    header = salt + struct.pack("!I", 4096) + bytes([len(as_public)]) + as_public
    return header + ct


def vapid_headers(endpoint, private_b64, subject):
    d = int.from_bytes(b64d(private_b64), "big")
    key = ec.derive_private_key(d, ec.SECP256R1())
    u = urllib.parse.urlparse(endpoint)
    header = b64e(json.dumps({"typ": "JWT", "alg": "ES256"}, separators=(",", ":")).encode())
    claims = b64e(json.dumps({"aud": f"{u.scheme}://{u.netloc}", "exp": int(time.time()) + 12 * 3600,
                              "sub": subject}, separators=(",", ":")).encode())
    signing_input = f"{header}.{claims}".encode()
    r, s = decode_dss_signature(key.sign(signing_input, ec.ECDSA(hashes.SHA256())))
    jwt = f"{header}.{claims}.{b64e(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"
    return {"Authorization": f"vapid t={jwt}, k={b64e(_pub_bytes(key.public_key()))}"}


def parse_subscriptions(raw):
    """
    Lukee PUSH_SUBSCRIPTION-salaisuuden sallivasti: yksi tilaus, lista tai useampi peräkkäin.
    Sietää ylimääräiset välilyönnit, rivinvaihdot ja ympäröivät lainausmerkit.
    Palauttaa (tilaukset, virheviesti).
    """
    raw = (raw or "").strip().strip("'").strip()
    if raw.startswith('"') and raw.endswith('"'):
        try:
            raw = json.loads(raw)
        except ValueError:
            raw = raw[1:-1]
    a, b = raw.find("{"), raw.rfind("}")
    if a < 0 or b < a:
        # base64-koodattu tilaus käy myös
        try:
            dec = base64.b64decode(raw + "=" * (-len(raw) % 4), altchars=b"-_" if "-" in raw or "_" in raw else None).decode()
            if dec.strip().startswith(("{", "[")):
                return parse_subscriptions(dec)
        except Exception:
            pass
        hint = ("näyttää API-avaimelta" if len(raw) == 32 and raw.isalnum() else
                "näyttää VAPID-avaimelta" if len(raw) == 43 else
                "näyttää pelkältä endpoint-osoitteelta, avaimet puuttuvat" if raw.startswith("http") else
                "sisältää sanat endpoint/p256dh mutta ei aaltosulkeita" if "p256dh" in raw else
                "alkaa merkillä " + repr(raw[:1]))
        return [], (f"PUSH_SUBSCRIPTION ei ole sovelluksen tilaus ({len(raw)} merkkiä"
                    + (f", {hint}" if hint else "") + "). Kopioi se sovelluksesta: "
                    "Ilmoitukset puhelimeen → Ota ilmoitukset käyttöön → Kopioi tilaus.")
    body = raw[a:b + 1]
    try:
        data = json.loads(body if raw[:a].strip() != "[" else "[" + body + "]")
    except ValueError:
        try:
            data = json.loads("[" + body.replace("}{", "},{").replace("}\n{", "},{") + "]")
        except ValueError:
            return [], "PUSH_SUBSCRIPTION on katkennut tai muuttunut kopioidessa. Kopioi tilaus sovelluksesta uudelleen kokonaan."
    subs = data if isinstance(data, list) else [data]
    subs = [x for x in subs if isinstance(x, dict) and x.get("endpoint") and (x.get("keys") or {}).get("p256dh")]
    if not subs:
        return [], "PUSH_SUBSCRIPTION:sta puuttuu endpoint tai avaimet. Kopioi tilaus sovelluksesta uudelleen."
    return subs, None


def send(subscription, payload, private_b64, subject, ttl=3600):
    body = encrypt(json.dumps(payload, ensure_ascii=False).encode(),
                   b64d(subscription["keys"]["p256dh"]), b64d(subscription["keys"]["auth"]))
    headers = {"Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
               "TTL": str(ttl), "Urgency": "high",
               **vapid_headers(subscription["endpoint"], private_b64, subject)}
    req = urllib.request.Request(subscription["endpoint"], data=body, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=15) as r:
        return r.status
