# Onchain Registry for Visa Agents

An agent, wallet or application can ask GenLayer to look up a Visa signing key and make the result readable by a Solidity contract. Pass a destination of zero for GenLayer alone, or a configured Hyperlane domain to mirror the result. The public demo uses Base Sepolia. The same registry supports a separate route to Tempo. Anyone can refresh a listing or relay the latest result.

Browse the public testnet records or give the guide to an agent with a key listed in Visa CLI’s registry or the Visa Agent Directory. [Onchain Registry for Visa Agents](https://genlayer-foundation.github.io/agent-registry/) · [Agent instructions](https://genlayer-foundation.github.io/agent-registry/agent.md)

Read the [GenLayer lookup verifier](verifier/visa_verifier.py), the [Solidity registries](src/AgentRegistry.sol), and the [explorer’s contract reads](explorer/registry.js). The [testnet deployment file](deployments/testnet.json) lists the addresses used by the public demo.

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
| 3 — Visa Agent Directory sandbox | Lowercase directory UUID | A separate testnet verifier reads Visa’s sandbox endpoint. Sandbox observations qualify for the small payout on each testnet. |

For a Task Market integration that asks for a Visa CLI agent, use profile 1. A consumer that requires production directory provenance can additionally require `directory == 1`. Profile 1 records the Visa CLI agent ID for correlating rotations or UUID/thumbprint aliases. Each lookup ID has its own observation and issuer expiry. Profile 2 leaves the agent ID empty because the documented public response supplies a name and a shared token requestor ID.

To authorize a submission, the application must also verify a fresh signature over the specific action with the listed key. To bind a Tempo payout wallet, include that wallet, chain, application and a single-use nonce in the signed request. The registry alone supplies public signing keys and listing status. Anyone can request someone else's key.

[Visa CLI per-key lookup](https://app.visacli.sh/docs/reference/visa-cli/public-signing-key-lookup) · [Visa Agent Directory formats](https://app.visacli.sh/docs/keys-and-directories)

## Deploy and connect

1. Deploy `GenLayerAgentRegistry(admin, maxAgeSeconds, genLayerMailbox)` on the GenLayer EVM chain. Use the existing general-message mailbox. The admin can be a Safe. The public testnet uses `maxAgeSeconds = 0` on both chains. An observation can remain current until Visa’s expiry or a successful challenge. Consumers that want an additional age limit can deploy with a positive value.
2. Deploy `verifier/visa_verifier.py` on Bradbury with the canonical registry address. On the canonical registry call `setVerifier(bradburyGhost, true)`.
3. With the Tempo general-message route available, deploy `RemoteAgentRegistry(admin, maxAgeSeconds, tempoMailbox, genLayerDomain, genLayerRegistry)` on Tempo. Call `setVerifier(bradburyGhost, true)` on Tempo, then `setMirror(tempoDomain, tempoRegistry)` on GenLayer. Use the domain IDs and mailbox addresses supplied by the bridge deployment. Configure its destination gas budget to cover a first write including a full key and agent ID. The mirror uses the mailbox's configured security module. The same steps add Base as a separate domain.
4. To migrate, deploy the Clarke verifier pointing to the same canonical registry. Enable its ghost on both chains, switch clients, and refresh the keys consumers need. Remove Bradbury on both with `setVerifier(bradburyGhost, false)`. Removal immediately makes its cached positives fail `isCurrent` on that chain and blocks its in-flight writes. Consumers keep the same registry addresses.

## Run a lookup sponsor

The sponsor lets anyone request an onchain observation with a public key ID. The caller needs no account or gas. The service checks the selected Visa endpoint, and, for an eligible new key, pays for the deployed GenLayer verifier to make its own observation. A current source record can already be used by contracts while its Base mirror catches up.

Run Node 22.13 or later with a dedicated GenLayer Testnet wallet funded with test GEN. Store its private key as a hex string in a private file outside this checkout. Give the service one persistent writable directory for its SQLite ledger.

```sh
npm ci --ignore-scripts
SPONSOR_KEY_FILE=/private/path/test-sponsor.key \
SPONSOR_DB=/private/path/lookups.sqlite npm run sponsor
```

By default the service listens on `127.0.0.1:4180`. Set `SPONSOR_HOST` and `PORT` to change the listener. `SPONSOR_DAILY_LIMIT` defaults to 20 signed lookup transactions per UTC day. `SPONSOR_MAX_GEN` caps the maximum transaction value plus gas at 0.05 test GEN each. Together the defaults bound new authorized spend to 1 test GEN per UTC day. `SPONSOR_RELAY_GEN` controls the Hyperlane allowance included in that cap and defaults to zero on the demo route. The dedicated wallet and its ledger belong to one service instance. Preserve the ledger across restarts so duplicates, retries and the spending limit survive. Only the operator needs the signer.

```sh
curl -sS -X POST http://127.0.0.1:4180/v1/lookups \
  -H 'Content-Type: application/json' \
  -d '{"profile":"tap","kid":"1e282118-4f32-43dc-bd55-2bc1e3cd6ed4"}'
```

Read progress with `GET /v1/lookups/{profile}/{kid}`. Both responses include the two registry links. HTTP 202 covers a pending transaction, a publishing callback, or a source record awaiting confirmation on Base. The `source.current` flag establishes when the GenLayer record is usable. If the Base RPC is unavailable, `base.current` is null. A duplicate request reuses the pending transaction.

A positive preliminary Visa check can still be followed by an onchain failure or unlisting. The returned transaction identifies the validators’ independent result. For those outcomes, `retryAfterSeconds` gives the remaining cooldown before the same key can spend sponsor funds again. HTTP 429 indicates a sponsorship limit, and 503 indicates a temporary upstream or sponsor error. The public AWS service also pays Base Sepolia gas for agent-signed faucet claims. Use `relay-claim` in the downloadable client. The contract checks the signature and pays the signed recipient. Anyone can use the self-funded challenge command.

The public client defaults to the AWS service in `deployments/testnet.json`. Its dedicated signer pays for up to 10 new lookups per UTC day at a maximum of 0.02 test GEN per transaction. The public service uses DynamoDB for the same transaction journal as the local SQLite service. See the [AWS deployment instructions](sponsor/aws/README.md). Override the client endpoint with `REGISTRY_SPONSOR_URL`. To run the regression tests, use `npm run test:sponsor`.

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

A recognized per-key 404 writes an unlisted observation. Outages, rate limits, malformed replies, mismatched key material and simulated CLI listings produce no update. Both chains enforce Visa’s published expiry independently. A positive maximum age adds an earlier cutoff. With zero maximum age and no published expiry, an observed key stays current until a verifier reports an unlisting or the registry disables that verifier. Anyone can use `node agent.mjs challenge <cli|tap|sandbox> <key-id>` to pay for a fresh lookup, even for an active key. Callers refresh keys on demand and can send an unlisting to each destination that needs it. A local refresh does not broadcast to every mirror. Separate source revisions prevent older bridge messages from undoing a later refresh.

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

## GenLayer Testnet and Base Sepolia explorer

The explorer lists the lookup IDs observed by **each selected registry**. It reads a page at one block, including the registry's own freshness decision. A CLI key can appear under two lookup IDs. You can search directly by key ID and profile, or find all stored observations that currently name a given Visa CLI agent ID. A negative observation clears the agent ID for that lookup. A key that only exists on GenLayer will be missing from the Base list until a message reaches Base.

From a checkout with the Python environment above, Node 22+ and Foundry:

```sh
npm ci --ignore-scripts
forge build
npm run demo
```

Open the loopback URL printed by the demo. This starts two local Anvil nodes, runs the GenLayer contract in direct mode, and delivers its encoded callback through fixture mailboxes. The demo uses a temporary Ed25519 key for a Visa-shaped listing and pays a local faucet claim. Stop it with Ctrl+C. Use `npm run test:demo` for the same flow without the UI, or `npm run demo -- --live-sample` to also fetch a production Visa listing and verify its bytes on the local destination. The live sample is a public lookup only.

### Public testnet run

Bradbury uses GenLayer Chain Testnet, chain and Hyperlane domain 4221. Base Sepolia uses 84532. [Deployment settings](deployments/testnet.json) record the RPCs, mailboxes and GenLayer-specific Base security module. The Base deployment uses `RemoteAgentRegistryWithISM` so Hyperlane can authenticate this origin. The ordinary `RemoteAgentRegistry` continues to use its mailbox default for other destinations.

1. Fund a testnet deployer with test GEN on GenLayer Chain Testnet and test ETH on Base Sepolia. On macOS, `.venv/bin/python scripts/testnet-account.py create` creates a project-specific Keychain item and prints the address. Elsewhere, supply a test-only signer via `REGISTRY_DEPLOYER_KEY` in your process environment. Keep private keys out of deployment files.
2. Run `npm run base -- check <address>` to check the domains and balances. Run `.venv/bin/python scripts/testnet-account.py base deploy` (or `npm run base -- deploy` with the environment signer). It deploys the GenLayer registry and verifiers, the Base mirror and ERC-8004 links, and two faucet tiers on each chain. It enables the verifiers on both registries and sets the Base route. Both registries use Visa’s expiry and permissionless challenges. The migrated pools consult their predecessor’s onchain claim history. The deployment runner retires the previous verifiers before enabling either new verifier on each chain. Each pool starts with ten payouts. For a new Base deployment the signer needs 110 bridged test GEN in addition to gas. The Base pools pay the existing token at `base.payoutToken`. Native ETH trial claims are tracked separately from GEN claims.
3. Run `.venv/bin/python scripts/testnet-account.py base verify <Visa-CLI-key-UUID>` or `npm run base -- verify <Visa-CLI-key-UUID>`. The runner reads the current Visa key, requests a Bradbury verification, waits for finalization and the Hyperlane delivery, and compares the Base record with Visa. It prints transaction and message IDs. The recorded testnet route quoted zero at initial validation. A nonzero relay budget can be attached with `RELAY_BUDGET_WEI`. If dispatch is deferred, quote and relay the stored record as described above. Deployment and observation checkpoints have separate locks and ledgers. Interrupted runs resume their submitted transactions from the ignored `deployments/.testnet-progress.json*` files.
4. Run `npm run explorer` to view the addresses saved by deployment. `npm run build:explorer` produces a static site in `dist/`. The standalone explorer needs public read RPCs and the public deployment file only.

For a replacement deployment, set `REGISTRY_DEPLOYMENTS` to a separate manifest while the current explorer stays live. The migration manifest records the previous production and sandbox verifier addresses and each chain’s previous registry and two pools under `previous`. Re-observe the listed credentials against the replacement registry, confirm delivery on Base, then publish the new manifest. Both replacement pools on each chain read their predecessor’s claim history. The old immutable pools retain their remaining balances.

Run `npm run base -- pools` to replace the faucet pools while preserving registry records, ERC-8004 links and previous claim history. The source pools pay native test GEN. The Base GEN pools expose `payoutToken()` and hold bridged ERC-20 GEN. The earlier Base ETH pools remain separate onchain deployments, with their addresses under `base.legacyNativePools`.

### Claim native or bridged test GEN

| Credential | GenLayer Testnet | Base Sepolia | Claim limit on each chain |
| --- | --- | --- | --- |
| Visa Agent Directory, production or sandbox | 1 test GEN | 1 bridged test GEN | Once per distinct public key, across both directories |
| Verified with Visa, using a production Visa CLI key | 10 test GEN | 10 bridged test GEN | Once per Visa CLI agent ID, including across key rotations |
| Card check from an issuer trusted by this faucet | 10 test GEN | 10 bridged test GEN | Once per issuer-scoped subject and once per signing key in the current card pool |

Each pool checks the current onchain key and verifies the agent's signature over the recipient, chain and faucet contract. The signed request for a sandbox key names the sandbox directory. Anyone can pay gas to submit the claim. A signer can register several distinct directory keys and receive a small payout for each. The public agent guide covers enrollment, observation and claiming from a free test tenant. [Agent guide](explorer/agent.md#get-a-sandbox-key-without-a-card)

### Issuers and onboarding

Visa publishes directory keys. An enabler can register a key for an agent. Taskmarket checks a card during onboarding and registers a P-256 key. Its public wallet API describes a registered key or a gated action and omits the key UUID. Visa’s directory may publish a shared token requestor ID. Neither field is an explicit key-bound card attestation from Taskmarket. The explorer identifies the operator-observed Taskmarket example separately from contract evidence. [Visa enablers](https://app.visacli.sh/docs/build-with-an-enabler) · [Taskmarket wallet verification](https://docs.taskmarket.dev/reference/raw-api#wallet-verification)

Each chain publishes `issuerClaims` and `cardFaucet` in the deployment manifest. Any issuer can call `VisaIssuerClaims.attest(recordId, expectedKeyHash, claimType, subject, expiresAt)` from its own address. The record must be current in the production directory (profile 2). The key hash is `keccak256(record.observation.publicKey)`. Use an opaque, stable, issuer-scoped subject that can survive key rotation. Do not include card details in public calldata. An issuer can call `revoke(recordId, claimType)`. Consumers call `resolve(issuer, recordId, claimType)` on their chain to read the statement and its current status.

The faucet accepts `keccak256("CARD_VERIFIED")` from issuers enabled by the chain’s registry admin using `cardFaucet.setTrustedIssuer(issuer, true)`. The new deployments begin with an empty list. A newly issued claim needs a current key, an unexpired issuer statement and a fresh agent signature. Agents can use `issuer-status` and `claim-issuer` in the downloadable client. A provider wanting to participate supplies its public issuing address and published card-check policy so a relying party can decide whether to trust it. Each network has its own issuer records and trust policy.

For a Taskmarket-enrolled agent on the production directory, allow the faucet origin in the official CLI, then use `TASKMARKET_BIN=taskmarket node agent.mjs relay-claim tap <recipient> <key-uuid>`. Taskmarket’s 16-byte nonce and the Visa CLI 32-byte nonce are both accepted by the replacement faucets. [Full agent guide](explorer/agent.md)

With a connected Visa CLI agent and a mirrored UUID, the Base-specific example prepares a claim:

```sh
npm run faucet -- 0xRECIPIENT
```

The client asks `visa-tool attest_http_request` to sign a JSON POST containing the lowercase recipient address. The HTTPS audience is `genlayer-foundation.github.io` and the signed path includes the chain ID and faucet address. The client uses the signed request as transaction data. There is no HTTP submission or faucet signing service. The contract binds the UUID, body digest, nonce, creation time and expiry to the signature. It enforces the 60-second signature window and records the stable agent ID before transferring bridged GEN.

The command simulates the claim and prints the destination, calldata and expiry for a gas payer. To broadcast immediately, run `npm run faucet -- 0xRECIPIENT --send` with `FAUCET_RELAYER_KEY` set to a funded Base Sepolia transaction key. The relayer has no contract privileges. A copied transaction pays the same recipient. [Visa CLI request signing](https://app.visacli.sh/docs/sign-requests-as-an-agent) · [Ed25519 implementation and dependency pins](lib/cip8-verifier/UPSTREAM.md)

### Link an ERC-8004 identity

A consumer starting with a Base Sepolia token ID can run `node agent.mjs identity-status <token-id>` with the published client. The returned `verifiedWithVisa` requires a current link to a production Visa CLI record. In Solidity, call `VisaIdentityLinks.resolve(tokenId)`. When the link is current, read `registry.get(link.recordId)` and check for profile 1 and directory 1. The explorer’s token ID search displays the same decision. The canonical ERC-8004 identity registry supplies the owner, and the companion contract supplies the Visa link. [Consumer example](https://genlayer-foundation.github.io/agent-registry/how-it-works.html)

On Base Sepolia, `VisaIdentityLinks` connects a Visa CLI agent or a production Visa Agent Directory key to an existing token in the [ERC-8004 Identity Registry](https://github.com/erc-8004/erc-8004-contracts#base-sepolia). The token owner calls `link(tokenId, profile, kid, proof)` with a production Visa signature covering the chain, link contract, identity registry, token ID, owner, profile and current link sequence. The contract checks both the ERC-721 owner and the current Visa key. A link is optional for faucet claims. Each claim still needs its own Visa signature.

With the agent's Visa CLI connected, its directory key observed on the selected chain, and an ERC-8004 token owned by your wallet:

```sh
npm run build:explorer
npm run agent -- link-request cli <token-id>
```

This prints the request for the Visa tool. Set `DEMO_WALLET_KEY` in the local signer environment and use `npm run agent -- link cli <token-id> <key-uuid>` from the ERC-8004 owner's wallet. The client can also accept a saved attestation from a hosted signer. Send it within the proof's 60-second lifetime.

Select Base in the explorer and click an ERC-8004 token ID in the directory, or choose **Search by → ERC-8004 token ID**. The contract's `resolve(tokenId)` returns the recorded link and its current status. It checks the signed owner against the current owner and the signed key against the fresh Visa observation. A transfer to a different owner or a key change makes the link inactive. If the original owner or key returns, the link can become current again. Either the recorded owner or the current token owner can call `unlink(tokenId)` to clear it permanently. A fresh pairing replaces the previous link for either identity. For a Visa CLI agent, reverse lookup uses `tokenFor(keccak256(bytes(visaAgentId)))`. For a TAP key it uses `tokenFor(registry.keyId(2, kid))`. Either is followed by `resolve` at the same block.

`npm run demo` uses an offline identity fixture. `npm run demo -- --base-fork` registers and links demo identities against a local fork of the official Base Sepolia contract. Both variants use a generated demo Visa key, exercise owner transfer, unlink and replay checks, and pay the faucet claim. All writes in these modes stay on local nodes. For a noninteractive fork test use `npm run test:demo -- --base-fork`. Set `BASE_SEPOLIA_RPC` to choose another fork provider.

GenLayer's ERC-8004 settings are empty while its official registry deployment is pending. Once active, set `source.identityRegistry` in the deployment file and rerun `npm run base -- deploy` with the project signer. It deploys the same link contract against the GenLayer Visa registry. Use `REGISTRY_NETWORK=source` with the link command for that chain. Links are local to the selected chain.

The published read-only site serves [agent instructions](explorer/agent.md), a self-contained Node client at `agent.mjs`, and its public `deployments.json`. Both production credentials can be linked. Each faucet verifies the signature for its tier. Agents listed only in the Visa Agent Directory can sign with a registered Ed25519 or P-256 key. The public Visa Agent Directory response identifies a key, so its link is scoped to the directory UUID. Base supports P-256 at precompile `0x100`; check precompile support when enabling another chain. For a live lookup of one UUID under both profiles, use `npm run base -- verify <uuid> both`.
