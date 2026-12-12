# SPDX-License-Identifier: GPL-3.0-or-later
# Checks contract 2's vectors with an independent Noise implementation (python `noiseprotocol`),
# building the prologue independently from the spec: u16 BE length-prefixed
# "novadeck-tunnel", offer, selection, slot, origin.
# Usage: python noise_vectors.py <channel-v1.json>   (exit 0 = all match)
import json, struct, sys
from noise.connection import NoiseConnection, Keypair
from noise.exceptions import NoiseInvalidMessage
from cryptography.exceptions import InvalidTag
import warnings
warnings.simplefilter("ignore")

def framed(*parts):
    return b"".join(struct.pack(">H", len(p)) + p for p in parts)

def conn(initiator, prologue, v):
    c = NoiseConnection.from_name(v["protocol"].encode())
    if initiator:
        c.set_as_initiator()
        c.set_keypair_from_public_bytes(Keypair.REMOTE_STATIC, bytes.fromhex(v["hostStaticPublic"]))
        c.set_keypair_from_private_bytes(Keypair.EPHEMERAL, bytes.fromhex(v["guestEphemeralSecret"]))
    else:
        c.set_as_responder()
        c.set_keypair_from_private_bytes(Keypair.STATIC, bytes.fromhex(v["hostStaticSecret"]))
        c.set_keypair_from_private_bytes(Keypair.EPHEMERAL, bytes.fromhex(v["hostEphemeralSecret"]))
    c.set_prologue(prologue)
    c.start_handshake()
    return c

def main(path):
    v = json.load(open(path))
    slot, origin = v["slot"].encode(), v["origin"].encode()
    for case in v["cases"]:
        offer, selection = bytes.fromhex(case["offer"]), bytes.fromhex(case["selection"])
        prologue = framed(b"novadeck-tunnel", offer, selection, slot, origin)
        assert prologue.hex() == case["prologue"], (case["name"], "prologue")
        keys = {**v, **case}
        g, h = conn(True, prologue, keys), conn(False, prologue, keys)
        m1 = g.write_message(b"")
        assert m1.hex() == case["message1"], (case["name"], "message 1")
        h.read_message(m1)
        m2 = h.write_message(b"")
        assert m2.hex() == case["message2"], (case["name"], "message 2")
        g.read_message(m2)
        assert g.get_handshake_hash().hex() == case["handshakeHash"], (case["name"], "hash")
        for f in case["guestToHost"]:
            ct = g.encrypt(bytes.fromhex(f["plaintext"]))
            assert ct.hex() == f["ciphertext"], (case["name"], "guest frame")
            assert h.decrypt(ct).hex() == f["plaintext"]
        for f in case["hostToGuest"]:
            ct = h.encrypt(bytes.fromhex(f["plaintext"]))
            assert ct.hex() == f["ciphertext"], (case["name"], "host frame")
            assert g.decrypt(ct).hex() == f["plaintext"]
    if "hosts" in v:
        print("ok")
        return
    t = v["tampered"]
    gp = framed(b"novadeck-tunnel", bytes.fromhex(t["guestOffer"]), bytes.fromhex(t["selection"]), slot, origin)
    hp = framed(b"novadeck-tunnel", bytes.fromhex(t["hostOffer"]), bytes.fromhex(t["selection"]), slot, origin)
    assert gp.hex() == t["guestPrologue"] and hp.hex() == t["hostPrologue"]
    g, h = conn(True, gp, v), conn(False, hp, v)
    try:
        h.read_message(g.write_message(b""))
    except (NoiseInvalidMessage, InvalidTag):
        print("ok")
        return
    raise AssertionError("tampered offer was accepted")

if __name__ == "__main__":
    main(sys.argv[1])
