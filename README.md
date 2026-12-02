# Visa Agent Registry on GenLayer

An agent, wallet or application can ask GenLayer to look up a Visa signing key and make the result readable by a Solidity contract. Pass a destination of zero for GenLayer alone, or the configured Hyperlane domain for Tempo. The caller supplies a key ID and the verifier constructs the URL. Anyone can refresh a listing or relay the latest result.

## Components

| Contract | Where it runs | Responsibility |
| --- | --- | --- |
| `VisaVerifier` | Bradbury, later Clarke | Reads the per-key HTTPS endpoint. Validators independently extract and compare the public key, its status and expiry. A finalized external call carries the result to the EVM registry. |
| `GenLayerAgentRegistry` | GenLayer Chain EVM | Accepts callbacks from approved verifier ghost addresses. Stores the observation and optionally dispatches it to the configured destination. |
| `RemoteAgentRegistry` | Tempo, with the same code usable on Base | Checks the local mailbox, origin Hyperlane domain, sending GenLayer registry and approved verifier. Stores the latest revision. |

## Look up a key

| Profile | Key ID | Evidence |
| --- | --- | --- |
| 1 — Visa CLI | Lowercase directory UUID or 43-character JWK thumbprint | Active Visa CLI agent ID and its Ed25519 key. The verifier derives the thumbprint from the published key. Provenance records whether the listing refers to the Visa production directory, sandbox or an unspecified origin. |
| 2 — Visa Agent Directory | Lowercase directory UUID | Active production directory key, Ed25519 or P-256. A directory listing alone does not establish card onboarding. |

For a Task Market integration that asks for a Visa CLI agent, use profile 1. A consumer that requires production directory provenance can additionally require `directory == 1`. Profile 1 records the Visa CLI agent ID for correlating rotations or UUID/thumbprint aliases. Each lookup ID has its own freshness window. Profile 2 leaves the agent ID empty because the documented public response supplies a name and a shared token requestor ID.

To authorize a submission, the application must also verify a fresh signature over the specific action with the listed key. To bind a Tempo payout wallet, include that wallet, chain, application and a single-use nonce in the signed request. The registry alone supplies public signing keys and listing status. Anyone can request someone else's key.

[Visa CLI per-key lookup](https://app.visacli.sh/docs/reference/visa-cli/public-signing-key-lookup) · [Visa Agent Directory formats](https://app.visacli.sh/docs/keys-and-directories)

## Deploy and connect

1. Deploy `GenLayerAgentRegistry(admin, maxAgeSeconds, genLayerMailbox)` on the GenLayer EVM chain. Use the existing general-message mailbox. The admin can be a Safe. Select a freshness window that exceeds normal GenLayer finalization and bridge latency and fits the application's tolerance for revocation lag. Both contracts take the window as a constructor argument.
2. Deploy `verifier/visa_verifier.py` on Bradbury with the canonical registry address. On the canonical registry call `setVerifier(bradburyGhost, true)`.
3. With the Tempo general-message route available, deploy `RemoteAgentRegistry(admin, maxAgeSeconds, tempoMailbox, genLayerDomain, genLayerRegistry)` on Tempo. Call `setVerifier(bradburyGhost, true)` on Tempo, then `setMirror(tempoDomain, tempoRegistry)` on GenLayer. Use the domain IDs and mailbox addresses supplied by the bridge deployment. Configure its destination gas budget to cover a first write including a full key and agent ID. The mirror uses the mailbox's configured security module. The same steps add Base as a separate domain.
4. To migrate, deploy the Clarke verifier pointing to the same canonical registry. Enable its ghost on both chains, switch clients, and refresh the keys consumers need. Remove Bradbury on both with `setVerifier(bradburyGhost, false)`. Removal immediately makes its cached positives fail `isCurrent` on that chain and blocks its in-flight writes. Consumers keep the same registry addresses.

## Submit once

With a signed GenLayer JS client, call `verify(profile, kid, destination)`. The callback needs an external-message gas allocation even for a local-only lookup. A remote lookup can attach a relay budget as the IC's transaction value. This budget is separate from the GenLayer consensus fee. The snippet uses the GenLayer JS 2.2 interfaces.

```js
import { deriveExternalMessageCallKey, encodeExternalMessageFeeParams } from "genlayer-js";
import { toFunctionSelector } from "viem";

// client is a GenLayer JS client on Bradbury or Clarke with an account.
// callbackGasLimit and callbackMaxGasPrice are bigint caps for GenLayer EVM execution.
// relayBudget is a bigint in native GenLayer units (wei), zero for local-only.
async function verify(client, verifier, registry, kid, destination, relayBudget, callbackGasLimit, callbackMaxGasPrice) {
  const allocations = [{
    messageType: 0, // External
    onAcceptance: false,
    recipient: registry,
    callKey: deriveExternalMessageCallKey(toFunctionSelector("publish(bytes,uint32,address)")),
    budget: callbackGasLimit * callbackMaxGasPrice,
    feeParams: encodeExternalMessageFeeParams({ gasLimit: callbackGasLimit, maxGasPrice: callbackMaxGasPrice }),
  }];
  const { distribution, feeValue } = await client.estimateTransactionFees({ messageAllocations: allocations });
  return client.writeContract({
    address: verifier,
    functionName: "verify",
    args: [1, kid, destination],
    value: relayBudget,
    fees: { distribution, feeValue, messageAllocations: allocations },
  });
}
```

Look for `Updated` on GenLayer and `Dispatched` with the Hyperlane message ID. Delivery is asynchronous. A `DispatchDeferred` means the local record is available and the initial dispatch failed, for example because the fee exceeded the supplied budget. Anyone can call `quote(id, domain)` and then `relay(id, domain, refundTo)` with that fee. If a message was dispatched but delivery is pending, track its message ID. An unused or deferred fee budget can be withdrawn by the credited caller with `withdrawRefund(to)`.

On either chain derive `id = registry.keyId(profile, kid)`. Read `registry.isCurrent(id)` for the acceptance decision and `registry.get(id)` for the raw public key, curve, observed time, expiry, provenance, verifier and revision. Ed25519 keys are 32 bytes. P-256 keys are the 32-byte X and Y coordinates concatenated. Revisions start at one. A record with revision zero has never been observed.

## Refresh and failure behavior

A recognized per-key 404 writes an unlisted observation. Outages, rate limits, malformed replies, mismatched key material and simulated CLI listings produce no update. Existing positives expire at the earlier of the key's published expiry and the configured maximum age measured from the GenLayer transaction timestamp. Callers refresh keys on demand and can send an unlisting to each destination that needs it. A local refresh does not broadcast to every mirror. Separate source revisions prevent older bridge messages from undoing a later refresh.

The initial URLs are fixed HTTPS endpoints. The pinned GenVM web API delegates redirect handling to the validator web module and exposes no final URL. A deployment that requires same-origin-only redirects must enforce this in that module. For an application demo, verify one active CLI key end to end and compare the destination bytes with Visa's published key.

## Run locally

Run the following from the repository root with Foundry and Python 3.12 or later installed.

```sh
forge test
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r verifier/requirements.txt
cd verifier
export GENVM_VERSION=v0.6.0-rc17
genvm-lint check visa_verifier.py
python -m pytest -q tests
```

The Solidity tests simulate both mailboxes and delivery ordering. The GenLayer direct-mode tests exercise the verifier with controlled HTTP responses, validator agreement and the exact callback ABI.
