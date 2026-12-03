"""Create or use this project's macOS Keychain account without printing its key."""
import ctypes as c
import os
import sys
from eth_account import Account

SERVICE = b"visa-agent-registry-testnet"
LABEL = b"bradbury-base-sepolia"
security = c.CDLL("/System/Library/Frameworks/Security.framework/Security")
length, contents = c.c_uint32(), c.c_void_p()
find = security.SecKeychainFindGenericPassword
status = find(None, len(SERVICE), SERVICE, len(LABEL), LABEL, c.byref(length), c.byref(contents), None)
if status == -25300 and sys.argv[1:] == ["create"]:
    secret = Account.create().key.hex().encode()
    status = security.SecKeychainAddGenericPassword(None, len(SERVICE), SERVICE, len(LABEL), LABEL,
                                                    len(secret), secret, None)
    if status:
        raise SystemExit(f"Could not save the testnet account in Keychain ({status}).")
elif status == 0:
    secret = c.string_at(contents, length.value)
    security.SecKeychainItemFreeContent(None, contents)
else:
    raise SystemExit(f"Testnet account unavailable in Keychain ({status}).")
account = Account.from_key(secret.decode())
if sys.argv[1:] in (["create"], ["address"]):
    print(account.address)
elif sys.argv[1:2] == ["base"] and sys.argv[2:3] in (["deploy"], ["pools"], ["verify"], ["check"]):
    os.environ["REGISTRY_DEPLOYER_KEY"] = "0x" + account.key.hex().removeprefix("0x")
    os.execvp("node", ["node", "scripts/base-testnet.mjs", *sys.argv[2:]])
elif len(sys.argv) == 3 and sys.argv[1] == "claim-sandbox":
    os.environ["DEMO_WALLET_KEY"] = "0x" + account.key.hex().removeprefix("0x")
    os.execvp("node", ["node", "dist/agent.mjs", "claim", "sandbox", account.address, sys.argv[2]])
else:
    raise SystemExit("Use create, address, base {check|deploy|pools|verify}, or claim-sandbox <key-uuid>.")
