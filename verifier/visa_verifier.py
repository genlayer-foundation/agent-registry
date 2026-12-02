# v0.4.0
# { "Depends": "py-genlayer:kzybg95x1gn21dw72m7hyg0maaap04n4nx55j9yt6fkdqxtz6bz0" }

import base64
import hashlib
import json
import re
from datetime import datetime

import genlayer as gl
from genlayer.types import Address, u8, u32, u64

CLI = "https://auth.visacli.sh/v1/tap/registry/keys/"
DIRECTORY = "https://agenticdirectory.visa.com"
SANDBOX = "https://sbx.agenticdirectory.visa.com"
UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
JKT = re.compile(r"[A-Za-z0-9_-]{43}")
ED25519_SPKI = bytes.fromhex("302a300506032b6570032100")
ABSENT = (0, 0, b"", "", 0)


@gl.evm.contract_interface
class Registry:
    class View:
        pass

    class Write:
        def publish(self, encoded: bytes, domain: u32, refund_to: Address, /) -> None: ...


def unix_time(text: str) -> int:
    stamp = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if stamp.tzinfo is None or stamp.timestamp() <= 0:
        raise ValueError("invalid timestamp")
    return int(stamp.timestamp())


def url64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def coordinate(value: str) -> bytes:
    if not JKT.fullmatch(value):
        raise ValueError("invalid coordinate")
    raw = base64.urlsafe_b64decode(value + "=")
    if len(raw) != 32 or url64(raw) != value:
        raise ValueError("noncanonical coordinate")
    return raw


def cli_public_key(key: dict) -> bytes:
    if key["algorithm"].lower() != "ed25519":
        raise ValueError("unsupported CLI algorithm")
    pem = base64.b64decode(key["publicKey"], validate=True).decode().strip().splitlines()
    if pem[:1] != ["-----BEGIN PUBLIC KEY-----"] or pem[-1:] != ["-----END PUBLIC KEY-----"]:
        raise ValueError("expected SPKI public key")
    der = base64.b64decode("".join(pem[1:-1]), validate=True)
    if not der.startswith(ED25519_SPKI) or len(der) != len(ED25519_SPKI) + 32:
        raise ValueError("invalid Ed25519 SPKI")
    raw = der[len(ED25519_SPKI):]
    jwk = json.dumps({"crv": "Ed25519", "kty": "OKP", "x": url64(raw)}, separators=(",", ":"))
    if url64(hashlib.sha256(jwk.encode()).digest()) != key["jkt"]:
        raise ValueError("public key does not match thumbprint")
    return raw


def cli_record(doc: dict, kid: str) -> tuple:
    if doc.get("simulated", False) is not False:
        raise ValueError("simulated listing")
    matches = [k for k in doc["keys"] if kid in (k.get("id"), k.get("jkt"))]
    if len(matches) != 1:
        raise ValueError("ambiguous or missing key")
    key = matches[0]
    agent = doc["id"]
    if not isinstance(agent, str) or not 0 < len(agent) <= 128 or key["agentId"] != agent:
        raise ValueError("invalid agent binding")
    if doc["isActive"] is False or key["status"] in ("inactive", "revoked", "expired", "paused"):
        return ABSENT
    if doc["isActive"] is not True or key["status"] != "active":
        raise ValueError("unknown listing state")
    expiry = key["expirationDate"]
    origin = (key.get("directory") or {}).get("directoryOrigin")
    directory = {None: 0, DIRECTORY: 1, SANDBOX: 2}[origin]
    return (0 if expiry is None else unix_time(expiry), 1, cli_public_key(key), agent, directory)


def directory_record(doc: dict, kid: str, environment: int) -> tuple:
    key = doc["key"]
    if key["id"] != kid or doc["agent"]["agentType"] not in ("known", "trusted"):
        raise ValueError("unexpected identity")
    if key["status"] in ("inactive", "revoked", "expired"):
        return ABSENT
    if key["status"] != "active":
        raise ValueError("unknown key status")
    jwk = key["publicKeyJwk"]
    alg = key["algorithm"].lower()
    if alg == "ed25519" and (jwk["kty"], jwk["crv"]) == ("OKP", "Ed25519"):
        curve, raw = 1, coordinate(jwk["x"])
    elif alg in ("ecdsa-p256", "ecdsa-p256-sha256", "es256", "p-256") and (jwk["kty"], jwk["crv"]) == ("EC", "P-256"):
        curve, raw = 2, coordinate(jwk["x"]) + coordinate(jwk["y"])
    else:
        raise ValueError("unsupported directory key")
    return (unix_time(key["expirationDate"]), curve, raw, "", environment)


def lookup(profile: int, kid: str, now: int) -> tuple:
    directory = SANDBOX if profile == 3 else DIRECTORY
    path = (CLI if profile == 1 else directory + "/.well-known/jwks/keys/") + kid
    response = gl.nondet.web.get(path, headers={"Accept": "application/json"})
    if response.status not in (200, 404) or not response.body or len(response.body) > 131072:
        raise ValueError("registry unavailable")
    doc = json.loads(response.body)
    if response.status == 404:
        if profile == 1 and (doc.get("code"), doc.get("detail")) == ("not_found", "tap_registry_entry"):
            return ABSENT
        if profile in (2, 3) and doc.get("message") == "The requested key was not found":
            return ABSENT
        raise ValueError("unrecognized negative response")
    record = cli_record(doc, kid) if profile == 1 else directory_record(doc, kid, 2 if profile == 3 else 1)
    return ABSENT if record[0] and record[0] <= now else record


class VisaVerifier(gl.contract.Contract):
    registry: Address
    sandbox_only: bool

    def __init__(self, registry: Address, sandbox_only: bool = False):
        self.registry = Address(registry)
        self.sandbox_only = sandbox_only

    @gl.public.write.payable
    def verify(self, profile: int, kid: str, destination: int) -> None:
        if profile not in (1, 2, 3) or (profile == 3) != self.sandbox_only or not 0 <= destination < 2**32:
            raise gl.vm.UserError("invalid profile or Hyperlane domain")
        if not UUID.fullmatch(kid) and not (profile == 1 and JKT.fullmatch(kid)):
            raise gl.vm.UserError("invalid key ID")
        observed = unix_time(gl.message.raw["datetime"])
        def read() -> list:
            return list(lookup(profile, kid, observed))

        def agrees(result: gl.vm.Result) -> bool:
            return isinstance(result, gl.vm.Return) and read() == result.calldata

        expiry, curve, raw, agent, directory = gl.vm.run_nondet(read, agrees)
        encoded = gl.evm.encode(
            tuple[u8, str, u64, u64, u8, bytes, str, u8],
            (profile, kid, observed, expiry, curve, raw, agent, directory),
        )
        Registry(self.registry).emit(value=gl.message.value).publish(
            encoded, u32(destination), gl.message.sender_address
        )
