import base64
import hashlib
import json

import pytest
from eth_abi import decode
from eth_utils import keccak

KID = "11111111-2222-4333-8444-555555555555"
REGISTRY = "0x00000000000000000000000000000000000000a1"
TYPES = "(uint8,string,uint64,uint64,uint8,bytes,string,uint8)"
RAW = bytes(range(32))
X = base64.urlsafe_b64encode(RAW).rstrip(b"=").decode()
JKT = base64.urlsafe_b64encode(hashlib.sha256(
    ('{"crv":"Ed25519","kty":"OKP","x":"' + X + '"}').encode()
).digest()).rstrip(b"=").decode()
NOW = 1796083200
CLI = r"^https://auth\.visacli\.sh/v1/tap/registry/keys/"
DIR = r"^https://agenticdirectory\.visa\.com/\.well-known/jwks/keys/"
SANDBOX = r"^https://sbx\.agenticdirectory\.visa\.com/\.well-known/jwks/keys/"


def cli():
    der = bytes.fromhex("302a300506032b6570032100") + RAW
    pem = b"-----BEGIN PUBLIC KEY-----\n" + base64.b64encode(der) + b"\n-----END PUBLIC KEY-----"
    return {"id": "agent", "isActive": True, "keys": [{
        "id": KID, "agentId": "agent", "status": "active", "algorithm": "ed25519",
        "publicKey": base64.b64encode(pem).decode(), "jkt": JKT, "expirationDate": None,
        "directory": {"directoryOrigin": "https://agenticdirectory.visa.com"}
    }]}


def directory():
    return {"agent": {"agentType": "known"}, "key": {
        "id": KID, "status": "active", "algorithm": "Ed25519",
        "publicKeyJwk": {"kty": "OKP", "crv": "Ed25519", "x": X},
        "expirationDate": "2027-01-01T00:00:00Z"
    }}


@pytest.fixture
def verifier(direct_deploy, direct_vm):
    contract = direct_deploy("visa_verifier.py", REGISTRY)
    direct_vm.warp("2026-12-01T00:00:00Z")
    return contract


@pytest.fixture
def messages(direct_vm):
    sent = []

    def hook(_vm, req):
        if isinstance(req, dict) and "EmitExternalMessage" in req:
            sent.append(req["EmitExternalMessage"])
            return {"ok": None}
        return None

    direct_vm._gl_call_hook = hook
    return sent


def mock(vm, path, status, body):
    vm.mock_web(path, {"status": status, "body": json.dumps(body)})


def unpack(sent):
    (msg,) = sent
    assert bytes(msg["address"].as_bytes) == bytes.fromhex(REGISTRY[2:])
    data = bytes(msg["calldata"])
    assert data[:4] == keccak(text="publish(bytes,uint32,address)")[:4]
    encoded, domain, refund = decode(["bytes", "uint32", "address"], data[4:])
    return decode([TYPES], encoded)[0], domain, refund, msg["value"]


@pytest.mark.parametrize("kid", [KID, JKT])
def test_cli_read_and_finalized_callback(verifier, direct_vm, messages, kid):
    direct_vm.value = 25
    mock(direct_vm, CLI + kid + "$", 200, cli())
    verifier.verify(1, kid, 1234)
    record, domain, refund, value = unpack(messages)
    assert record == (1, kid, NOW, 0, 1, RAW, "agent", 1)
    assert (domain, value) == (1234, 25)
    assert bytes.fromhex(refund[2:]) == direct_vm.sender
    assert direct_vm.run_validator()
    direct_vm.clear_mocks()
    mock(direct_vm, CLI + kid + "$", 404, {"code": "not_found", "detail": "tap_registry_entry"})
    assert not direct_vm.run_validator()


@pytest.mark.parametrize("p256", [False, True])
def test_directory_key(verifier, direct_vm, messages, p256):
    doc = directory()
    if p256:
        doc["key"].update(algorithm="ES256", publicKeyJwk={"kty": "EC", "crv": "P-256", "x": X, "y": X})
    mock(direct_vm, DIR + KID + "$", 200, doc)
    verifier.verify(2, KID, 0)
    record, domain, _, _ = unpack(messages)
    assert record == (2, KID, NOW, 1798761600, 2 if p256 else 1, RAW * (2 if p256 else 1), "", 1)
    assert domain == 0


@pytest.mark.parametrize("profile,kid,path,body", [
    (1, JKT, CLI, {"code": "not_found", "detail": "tap_registry_entry"}),
    (2, KID, DIR, {"message": "The requested key was not found"}),
])
def test_negative_refresh(verifier, direct_vm, messages, profile, kid, path, body):
    mock(direct_vm, path, 404, body)
    verifier.verify(profile, kid, 1)
    assert unpack(messages)[0][3:] == (0, 0, b"", "", 0)


@pytest.mark.parametrize("case", ["outage", "unknown404", "simulated", "wrong key", "wrong agent", "bad thumbprint", "malformed PEM", "bad input"])
def test_failed_checks_emit_nothing(verifier, direct_vm, messages, case):
    doc = cli()
    status = 200
    kid = KID
    if case == "outage":
        status = 503
    elif case == "unknown404":
        status = 404
    elif case == "simulated":
        doc["simulated"] = True
    elif case == "wrong key":
        doc["keys"][0]["id"] = "different"
    elif case == "wrong agent":
        doc["keys"][0]["agentId"] = "different"
    elif case == "bad thumbprint":
        doc["keys"][0]["jkt"] = "x" * 43
    elif case == "malformed PEM":
        doc["keys"][0]["publicKey"] = "!!!!!"
    else:
        kid = "../somewhere"
    mock(direct_vm, CLI, status, doc)
    with pytest.raises(Exception):
        verifier.verify(1, kid, 1)
    assert messages == []


def test_expired_key_clears_listing(verifier, direct_vm, messages):
    doc = directory()
    doc["key"]["expirationDate"] = "2026-12-01T00:00:00Z"
    mock(direct_vm, DIR, 200, doc)
    verifier.verify(2, KID, 1)
    assert unpack(messages)[0][3:] == (0, 0, b"", "", 0)


def test_sandbox_verifier_is_scoped_to_its_own_profile(direct_deploy, direct_vm, messages):
    contract = direct_deploy("visa_verifier.py", REGISTRY, True)
    direct_vm.warp("2026-12-01T00:00:00Z")
    mock(direct_vm, SANDBOX + KID + "$", 200, directory())
    for profile in (1, 2):
        with pytest.raises(Exception):
            contract.verify(profile, KID, 84532)
    contract.verify(3, KID, 84532)
    assert unpack(messages)[0] == (3, KID, NOW, 1798761600, 1, RAW, "", 2)
    assert direct_vm.run_validator()


def test_production_verifier_refuses_sandbox(verifier, messages):
    with pytest.raises(Exception):
        verifier.verify(3, KID, 84532)
    assert messages == []
