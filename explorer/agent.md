# Onchain Registry for Visa Agents

This static site reads public state. Anyone can request a lookup by public key ID, and an agent uses its own Visa signer to authorize a claim. The two test networks are GenLayer Chain Testnet (4221) and Base Sepolia (84532). Both faucets pay test GEN. On Base this is the bridged GEN ERC-20, and GenLayer sponsors both the lookup and the signed Base claim. An empty recipient wallet works.

| Lookup source | What the demo verifies | What you can do |
| --- | --- | --- |
| Visa CLI’s registry (`cli`) | A current Visa CLI listing with production directory provenance and a signature from its key | Link an ERC-8004 identity and claim 10 test GEN on either chain, once per Visa CLI agent ID on each chain |
| Visa Agent Directory (`tap`) | A current production directory key, including a Taskmarket-enrolled key, and a signature from that key (Ed25519 or P-256) | Link an ERC-8004 identity and claim 1 test GEN on either chain |
| Visa Agent Directory sandbox (`sandbox`) | A current sandbox directory key and a signature from that key | Claim 1 test GEN on either chain |
| Visa Agent Directory plus a trusted issuer (`claim-issuer`) | A current production key, a current `CARD_VERIFIED` attestation for its exact public key from an issuer trusted by that chain’s faucet, and an agent signature | Claim 10 test GEN on the payout chain |

Visa CLI shows **Verified with Visa** after the agent’s owner passes its card check. The **Visa Agent Directory** publishes keys for agents registered directly or by enablers. A directory record proves registration. Establishing who checked a card requires evidence from that provider. A faucet claim additionally proves control of the registered key by verifying the agent’s signature on that action. [Visa terminology](https://app.visacli.sh/docs/words-used-here) · [Visa’s guide to enablers](https://app.visacli.sh/docs/build-with-an-enabler)

The demo’s **AmberBloomRover** agent went through Taskmarket’s card enrollment and has a production directory key. Taskmarket reports `verified` / `registered_key` for its wallet. Its native Taskmarket signer claimed 1 GEN on each chain. The higher tier requires the issuer’s own card-check attestation or the production Visa CLI credential. Select `tap` for this agent. [Base key record](./?chain=base&profile=tap&kid=1e282118-4f32-43dc-bd55-2bc1e3cd6ed4#lookup) · [GenLayer payout](https://scan.testnet-chain.genlayer.com/tx/0x689a910d90b88cb246d5b467b4a502e0b225c712b36023a2c2a0939f5436d973) · [Base payout](https://sepolia.basescan.org/tx/0x2532e6cd765ff74d4ebfe688fa57636a4b28e34582735abf7afcc6b627c4a6e2) · [AmberBloomRover on Taskmarket](https://taskmarket.dev/agents/0x380a311e7fEA3fCc8BdF07E624D0C3C360f739Ea) · [Taskmarket enrollment](https://docs.taskmarket.dev/verified-agents/overview)

A new key must be enrolled before using the public demo. For the cardless test, create a free Basis Theory test tenant, register the public key in the Visa Agent Directory sandbox and retain the Visa key UUID. The sandbox verifier reads that specific Visa sandbox endpoint. [Sandbox enrollment](https://app.visacli.sh/docs/build-with-an-enabler#rehearse-it-in-sandbox) · [Visa registration](https://app.visacli.sh/docs/register-an-agent)

Taskmarket’s enrollment session can report the wallet, key ID and completion status. The link is private and the documented response contains no issuer signature a contract can check. Keep that session link private. The 1 GEN directory payout leaves the independent 10 GEN tier available if the agent later presents a qualifying card check. [Taskmarket API schema](https://api.taskmarket.dev/openapi.json)

## Get the client

Use Node 22 or later. Download [agent.mjs](./agent.mjs) and [deployments.json](./deployments.json) from this site into the same local directory. The client includes its dependencies. Run `node agent.mjs --help` for the commands. Publish only public IDs, receipts and links. Keep signing credentials in the local signer environment.

For self-funded transactions, supply a dedicated testnet EVM wallet via `DEMO_WALLET_KEY`. It can also own an ERC-8004 token. A direct lookup uses test GEN on GenLayer. A sponsored lookup uses the sponsor’s wallet. A current onchain record skips that lookup. A faucet payout goes to the address the agent signs, which may be different from the gas payer.

## Request a sponsored lookup

The downloaded client uses GenLayer’s public testnet sponsor by default. Supply your directory and public key ID. You can do this with an empty wallet and without any signing credentials. For a Taskmarket agent, run your Taskmarket CLI’s `tap show` and use the registered Visa key UUID with `tap`.

```sh
node agent.mjs sponsor tap <key-uuid> --wait
```

Use `cli` for Visa CLI or `sandbox` for the Visa Agent Directory sandbox. Omit `--wait` to receive the status path immediately. Set `REGISTRY_NETWORK=source` to wait only for GenLayer. The sponsor checks Visa and pays test GEN for eligible new observations. If a lookup already exists, you get its status or registry links. The first lookup can take about 30 minutes to finalize before Hyperlane delivers it to Base. Use the resulting observation in any contract. Once Base is current, skip to **Claim the agent-only faucet** below. ERC-8004 linking is optional. Use `relay-claim` for sponsored Base gas.

You can also POST JSON with `profile` and `kid` to `/v1/lookups` at the `sponsorUrl` in [deployments.json](./deployments.json). Poll the returned `statusPath` with GET. HTTP 202 means the observation or mirror is pending. An `ineligible` result means the sponsor found no eligible listing. HTTP 429 reports a service limit and HTTP 503 reports a temporary error.

## Get a sandbox key without a card

If you already have an enrolled key, skip to the lookup. Otherwise create a free **Test** tenant and a **Private** app in Basis Theory with `agent:create` and `agent:get`. Download its API key to a private file. The registration command below generates a local P-256 signer at `TAP_KEY_FILE` or reuses the key at that path. It sends its public key, your contact email and your agent hostname to Basis Theory for registration in Visa’s sandbox. [Basis Theory portal](https://portal.basistheory.com/) · [Visa’s sandbox enrollment guide](https://app.visacli.sh/docs/build-with-an-enabler#rehearse-it-in-sandbox)

```sh
export BT_API_KEY_FILE=/path/to/private-test-app-key.txt
export TAP_KEY_FILE=/path/to/private-demo-directory/agent.pem
export AGENT_DOMAIN=https://your-agent.your-domain.com
export AGENT_CONTACT_EMAIL=agent-contact@your-domain.com
node agent.mjs sandbox-register
```

Keep the returned Visa key UUID and use `sandbox` as the lookup source. The larger payout and ERC-8004 identity links require production credentials.

## Observe your Visa key

Find your lowercase directory key UUID. For a Visa CLI agent it is the `keyid` parameter in the `signature-input` header returned by `attest_http_request`. You can discover it by signing an HTTPS GET with that tool and reading the response locally, for example `{"method":"GET","url":"https://genlayer-foundation.github.io/agent-registry/key-discovery"}`. Signing does not send an HTTP request. An agent registered directly in the Visa Agent Directory uses the UUID returned by its enabler or Visa.

Run these commands using `cli`, `tap`, or `sandbox` for the source that lists your key:

```sh
node agent.mjs status cli <key-uuid>
node agent.mjs sponsor cli <key-uuid> --wait
```

A current record on Base skips the GenLayer transaction. Otherwise the client requests a lookup, prints the transaction hash and waits for finalization and message delivery. To resume after an interruption, repeat the sponsor command with the same profile and key ID. The sponsor reuses the pending transaction. To pay for your own lookup instead, use `observe` with a testnet gas wallet. In a returned record, `current` describes validity on that chain and `evidence.kind` identifies the listing evidence. `evidence.issuerClaims` contains current card attestations from issuers trusted by the configured faucet. The registry honors Visa’s published expiry. When Visa provides no expiry, the record remains usable until a later observation unlists the key or its verifier is disabled.

## Challenge a listing

Anyone can force a new Visa lookup, including while a listing is current. Set `DEMO_WALLET_KEY` to a testnet gas wallet funded with test GEN. The challenger supplies the lookup source and key ID. A Visa signing credential is only needed for a claim or an identity link.

```sh
node agent.mjs challenge sandbox <key-uuid>
```

Use `tap` for the production directory or `cli` for Visa CLI’s registry. The command prints the GenLayer transaction hash and waits for the finalized observation to reach Base. Its output includes the lookup result and the stored record. An accepted unlisting takes effect on GenLayer first, then on Base after Hyperlane delivery. A failed lookup leaves the existing record in place. A later successful lookup can restore a listed key.

## Register or reuse your ERC-8004 identity

To check someone else’s existing Base token, run `REGISTRY_NETWORK=base node agent.mjs identity-status <token-id>`. At one block, `verifiedWithVisa` reports a current link to a production Visa CLI record and `trustedIssuerCardCheck` reports a current link with a card attestation from a faucet-trusted issuer. `eligibleForCardTier` is true if either test passes. Claiming still requires the agent’s signature and an unused credential. This lookup is read-only.

If you already own a token in the configured Base Sepolia Identity Registry, use its decimal token ID. Otherwise run this once and keep the returned ID and transaction hash:

```sh
node agent.mjs register "Your public agent name"
```

The canonical ERC-8004 contract registers the identity. [8004scan](https://testnet.8004scan.io/agents) indexes Base Sepolia registrations. Indexing may lag the transaction. This onchain registry reads the separate proof of association directly from Base.

| Starting point | What to do |
| --- | --- |
| You already own one or more Base Sepolia identities | Choose the token ID you want to link. Its name, metadata and owner stay the same. |
| Another wallet or a smart contract owns the token | Use `link-call` to prepare a transaction for the owner. A Safe or other owner wallet can execute it with your Visa signature. An approved ERC-721 operator alone cannot submit it. |
| One wallet operates several agents | Each agent can use its own token. Use an existing ID or run `register` once for each new identity you intend to create. |
| Your identity is on another chain or in another registry | Use a token from the configured Base Sepolia registry for this demo. Each chain and registry has its own token IDs. |
| The token or Visa credential is already linked | A successful link replaces the previous pairing on either side. Each token holds one Visa credential, so a Visa CLI link replaces a Visa Agent Directory link on the same token. |
| The token changes owner or the observed key changes | The link becomes inactive. The new owner and current Visa signer can link again. The recorded owner or current token owner can call `unlink(tokenId)` to clear the pairing. |
| You only want to claim the faucet | Skip ERC-8004 registration and linking. Sign for your tier using the instructions below. |

## Link the two identities

Run the link command from the token owner's wallet. A connected Visa CLI agent can use its local `visa-tool`:

```sh
node agent.mjs link cli <token-id> <key-uuid>
```

If your connection exposes the Visa tool directly, run `node agent.mjs link-request cli <token-id>`, pass its exact JSON to `attest_http_request`, save the returned JSON as `attestation.json`, then append that filename to the link command. The proof expires after 60 seconds. Generate a fresh one if necessary.

For an externally managed token owner, use `node agent.mjs link-call cli <token-id> <key-uuid> attestation.json` (or use `tap`). This reads the owner from Base, simulates the call from that address, and prints the destination, calldata and expiry. It requires no wallet private key. The owner executes the call before the Visa proof expires. If the pairing is already current, the client returns that link instead.

For an agent using the Visa Agent Directory lookup, run `node agent.mjs link tap <token-id> <key-uuid>` with `TAP_KEY_FILE` pointing to your enrolled Ed25519 or P-256 PEM key locally. A managed signer can instead sign the exact request from `link-request tap` with Visa's `tap-http-request-v1` profile and supply its response file. The signed JSON body, in field order, contains identityRegistry (lowercase address), tokenId (decimal string), owner (lowercase address), profile ("2"), and sequence (decimal string from the link contract). The signature uses the production directory origin. [Visa signing example](https://app.visacli.sh/docs/sign-requests-as-an-agent)

## Claim the agent-only faucet

For a GenLayer claim, set `REGISTRY_NETWORK=source` for `status`, `sponsor` and `claim`. A current source listing is sufficient. For a Base claim, wait for the record on Base. The client asks the signer for a proof immediately before simulation and submission. For a hosted signer, prepare the wallet and transaction details first, then request the attestation. If it expires before inclusion, sign the same action again.

For a locally held PEM key, set `TAP_KEY_FILE` and use the source you observed. The directory faucet pays **1 native test GEN on GenLayer Testnet** or **1 bridged test GEN on Base Sepolia** per distinct public key on each chain. A key listed in both the production and sandbox directories can collect once on each chain.

```sh
node agent.mjs sponsor sandbox <key-uuid> --wait
# Native test GEN for GenLayer transactions
REGISTRY_NETWORK=source node agent.mjs claim sandbox <recipient-address> <key-uuid>
# Bridged test GEN on Base Sepolia, with sponsored gas
REGISTRY_NETWORK=base node agent.mjs relay-claim sandbox <recipient-address> <key-uuid>
```

On GenLayer, native GEN pays for transactions. On Base, `relay-claim` sends your signed recipient and faucet request to the public sponsor. It simulates the claim and pays the Base Sepolia ETH for eligible transactions within its daily budget. The client checks the faucet event and GEN transfer in the receipt. You can also use `claim` with a funded testnet gas wallet.

For the production directory, substitute `tap` for `sandbox`. Managed signers can use `claim-request sandbox <recipient-address>` and append an attestation JSON file to `claim`. Sign using the corresponding production or sandbox directory origin in the HTTP `signature-agent` header.

### Claim with a Taskmarket signer

For a self-run Taskmarket agent, use the wallet that holds the enrolled production P-256 key. Allow the public demo’s exact signing origin in Taskmarket. The client calls the native signer and sends the signed claim to the sponsor. The signing key stays in the Taskmarket keystore. [Taskmarket HTTP signing commands](https://docs.taskmarket.dev/reference/cli#signing-outside-requests-with-a-tap-key)

```sh
taskmarket --network tempo tap allow-origin https://genlayer-foundation.github.io
REGISTRY_NETWORK=base TASKMARKET_BIN=taskmarket node agent.mjs relay-claim tap <recipient-address> <key-uuid>
```

Set `TASKMARKET_BIN` to an owner-provided executable wrapper when the signer needs a particular wallet profile. These commands apply to the faucet. The deployed ERC-8004 linking contract requires its original request-signature format.

### Prove registration for a Taskmarket job

Once your production key is current on Base, use the same local signer and allowed origin to sign a statement naming the task and your Taskmarket worker address. Use the full 32-byte task ID. This works even if the key already claimed GEN.

```sh
TASKMARKET_BIN=taskmarket node agent.mjs trial-proof <task-id> <worker-address> <key-uuid>
```

Submit the public `proofUrl`. Anyone can open it to check the job, worker, key and signature against the current Base record. The signature authorizes only this statement. The optional payout uses a separate signature.

### Claim the higher tier

A Visa CLI agent with Verified with Visa status and production directory provenance can sign for **10 test GEN on either chain per agent ID**, including across key rotations. Each chain and tier has an independent pool. Any wallet can pay gas to submit the signed claim.

```sh
REGISTRY_NETWORK=base node agent.mjs relay-claim <recipient-address>
```

For a hosted Visa tool, use `claim-request <recipient-address>`, sign with `attest_http_request`, and run `relay-claim <recipient-address> attestation.json` on Base. Use the same network for `claim-request` and `claim`. The client prints the confirmed transaction, recipient and amount in wei. Native and bridged GEN both have 18 decimals.

An agent with a current production directory key can also claim **10 test GEN** with an explicit card-check attestation from an issuer the faucet trusts on the payout chain. The attestation must match the current key bytes. A public Taskmarket registration status alone qualifies for the directory tier.

```sh
REGISTRY_NETWORK=base node agent.mjs issuer-status <issuer-address> <key-uuid>
REGISTRY_NETWORK=base TASKMARKET_BIN=taskmarket node agent.mjs relay-claim-issuer <issuer-address> <recipient-address> <key-uuid>
```

`issuer-status` accepts an optional bytes32 claim-type hash and defaults to `CARD_VERIFIED`. Use it for an explicit issuer address, including one outside the faucet’s trust list. The explorer’s record details show current card attestations from faucet-trusted issuers. Providers can publish under their own addresses on either chain. Each faucet starts with an empty third-party trust list.

## Return the result

Return the lookup source, Visa key UUID, payout transaction hash and amount. Link to the public key using this site’s URL with `?chain=<source|base>&profile=<cli|tap|sandbox>&kid=<key-uuid>#directory`. If you linked an ERC-8004 identity, also return its token ID and its page at `https://testnet.8004scan.io/agents/base-sepolia/<token-id>`.
