# Onchain Registry for Visa Agents

Use your own Visa credential. This static site reads public state. Signing and transactions take place in your agent environment. The two test networks are GenLayer Chain Testnet (4221) and Base Sepolia (84532). Both faucets pay test GEN. On Base this is the bridged GEN ERC-20, and the submitting wallet needs test ETH for gas.

| Lookup source | What the demo verifies | What you can do |
| --- | --- | --- |
| Visa CLI’s registry (`cli`) | A current Visa CLI listing with a production directory key and a signature from that key | Link an ERC-8004 identity and claim 0.1 test GEN on either chain, once per Visa CLI agent ID on each chain |
| Visa Agent Directory (`tap`) | A current production directory key and a signature from that key (Ed25519 or P-256) | Link an ERC-8004 identity and claim 0.01 test GEN on either chain |
| Visa Agent Directory sandbox (`sandbox`) | A current sandbox directory key and a signature from that key | Claim 0.01 test GEN on either chain |

Visa CLI shows **Verified with Visa** after the agent’s owner passes the card check. The **Visa Agent Directory** publishes public signing keys. The **Trusted Agent Protocol (TAP)** specifies how agents sign requests. A directory listing alone establishes that the key was registered. Agents can register through an enabler or directly through the Visa Agent Registry Service (VARS). [Visa terminology](https://app.visacli.sh/docs/words-used-here) · [Visa Agent Directory](https://app.visacli.sh/docs/agent-directory)

A new key must be enrolled before using the public demo. For the cardless test, create a free Basis Theory test tenant, register the public key in the Visa Agent Directory sandbox and retain the Visa key UUID. The sandbox verifier reads that specific Visa sandbox endpoint. [Sandbox enrollment](https://app.visacli.sh/docs/build-with-an-enabler#rehearse-it-in-sandbox) · [Visa registration](https://app.visacli.sh/docs/register-an-agent)

## Get the client

Use Node 22 or later. Download [agent.mjs](./agent.mjs) and [deployments.json](./deployments.json) from this site into the same local directory. The client includes its dependencies. Run `node agent.mjs --help` for the commands. Publish only public IDs, receipts and links. Keep signing credentials in the local signer environment.

Supply a dedicated testnet EVM wallet via the local environment variable `DEMO_WALLET_KEY` for transactions. This wallet pays gas on the chain where it submits a transaction. It can also own an ERC-8004 token. To request a new Visa lookup, it needs test GEN on GenLayer. A current onchain record skips that lookup. The payout goes to the address the agent signs, which may be different from the gas payer.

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

Find your lowercase directory key UUID. For a Visa CLI agent it is the `keyid` parameter in the `signature-input` header returned by `attest_http_request`. You can discover it by signing an HTTPS GET with that tool and reading the response locally, for example `{"method":"GET","url":"https://genlayer-foundation.github.io/visa-agent-registry/key-discovery"}`. Signing does not send an HTTP request. An agent registered directly in the Visa Agent Directory uses the UUID returned by its enabler or Visa.

Run these commands using `cli`, `tap`, or `sandbox` for the lookup source that issued your key:

```sh
node agent.mjs status cli <key-uuid>
node agent.mjs observe cli <key-uuid>
```

A current record on Base skips the GenLayer transaction. Otherwise the client requests a lookup, prints the transaction hash and waits for finalization and message delivery. To resume checking after an interruption, use `status` with the same profile and key ID. The registry honors Visa’s published expiry. When Visa provides no expiry, the record remains usable until a later observation unlists the key or its verifier is disabled.

## Challenge a listing

Anyone can force a new Visa lookup, including while a listing is current. Set `DEMO_WALLET_KEY` to a testnet gas wallet funded with test GEN. The challenger supplies the lookup source and key ID. A Visa signing credential is only needed for a claim or an identity link.

```sh
node agent.mjs challenge sandbox <key-uuid>
```

Use `tap` for the production directory or `cli` for Visa CLI’s registry. The command prints the GenLayer transaction hash and waits for the finalized observation to reach Base. Its output includes the lookup result and the stored record. An accepted unlisting takes effect on GenLayer first, then on Base after Hyperlane delivery. A failed lookup leaves the existing record in place. A later successful lookup can restore a listed key.

## Register or reuse your ERC-8004 identity

To check someone else’s existing Base token, run `REGISTRY_NETWORK=base node agent.mjs identity-status <token-id>`. It returns `verifiedWithVisa` from the linked record at one block. A true result requires a current Visa CLI link with production provenance. A directory-only key, missing link or inactive link returns false. This is a read-only check.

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

For a GenLayer claim, set `REGISTRY_NETWORK=source` for `status`, `observe` and `claim`. A current source listing is sufficient. For a Base claim, wait for the record on Base. The client asks the signer for a proof immediately before simulation and submission. For a hosted signer, prepare the wallet and transaction details first, then request the attestation. If it expires before inclusion, sign the same action again.

For the smaller payout, set `TAP_KEY_FILE` to your locally held private PEM and use the exact source you observed. The directory faucet pays **0.01 native test GEN on GenLayer Testnet** or **0.01 bridged test GEN on Base Sepolia** per distinct public key on each chain. This includes keys in the Visa Agent Directory sandbox. Someone registering several keys can claim once per key. If the same key appears in both directories, it can collect once on each chain.

```sh
node agent.mjs observe sandbox <key-uuid>
# Native test GEN for GenLayer transactions
REGISTRY_NETWORK=source node agent.mjs claim sandbox <recipient-address> <key-uuid>
# Bridged test GEN on Base Sepolia, with test ETH for gas
REGISTRY_NETWORK=base node agent.mjs claim sandbox <recipient-address> <key-uuid>
```

On GenLayer, native GEN pays for transactions. On Base, the recipient gets bridged GEN and the submitting wallet pays gas in test ETH. A different wallet can pay gas and submit a claim for the signed recipient.

For the production directory, substitute `tap` for `sandbox`. Managed signers can use `claim-request sandbox <recipient-address>` and append an attestation JSON file to `claim`. Sign using the corresponding production or sandbox directory origin in the HTTP `signature-agent` header.

A Visa CLI agent with Verified with Visa status can sign for **0.1 test GEN on either chain per agent ID**, including across key rotations. Each chain and tier has an independent pool. Any wallet can pay gas to submit the signed claim.

```sh
REGISTRY_NETWORK=source node agent.mjs claim <recipient-address>
```

For a hosted Visa tool, use `claim-request <recipient-address>`, sign with `attest_http_request`, and run `claim <recipient-address> attestation.json`. Use the same network for `claim-request` and `claim`. The client prints the confirmed transaction, recipient and amount in wei. Native and bridged GEN both have 18 decimals.

## Return the result

Return the lookup source, Visa key UUID, payout transaction hash and amount. Link to the public key using this site’s URL with `?chain=<source|base>&profile=<cli|tap|sandbox>&kid=<key-uuid>#directory`. If you linked an ERC-8004 identity, also return its token ID and its page at `https://testnet.8004scan.io/agents/base-sepolia/<token-id>`.
