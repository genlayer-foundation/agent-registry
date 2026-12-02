"""Fixture used by the two-chain local demo to exercise the real verifier and callback ABI."""
import json
import os
import re
from pathlib import Path


def test_export_callback(direct_deploy, direct_vm):
    case = json.loads(os.environ["REGISTRY_DEMO_INPUT"])
    profile = case.get("profile", 1)
    contract = direct_deploy("visa_verifier.py", case["registry"], profile == 3)
    direct_vm.warp(case["datetime"])
    direct_vm.value = 7 if case["destination"] else 0
    sent = []

    def hook(_vm, req):
        if isinstance(req, dict) and "EmitExternalMessage" in req:
            sent.append(req["EmitExternalMessage"])
            return {"ok": None}
        return None

    direct_vm._gl_call_hook = hook
    origin = {
        1: "https://auth.visacli.sh/v1/tap/registry/keys/",
        2: "https://agenticdirectory.visa.com/.well-known/jwks/keys/",
        3: "https://sbx.agenticdirectory.visa.com/.well-known/jwks/keys/",
    }[profile]
    url = origin + case["kid"]
    direct_vm.mock_web("^" + re.escape(url) + "$", {"status": 200, "body": json.dumps(case["listing"])})
    contract.verify(profile, case["kid"], case["destination"])
    assert direct_vm.run_validator()
    (callback,) = sent
    assert bytes(callback["address"].as_bytes).hex() == case["registry"][2:].lower()
    Path(case["output"]).write_text("0x" + bytes(callback["calldata"]).hex())
