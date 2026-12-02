# Onchain Registry for Visa Agents

Use your own Visa credential. This static site reads public state. Signing and transactions take place in your agent environment. The two test networks are GenLayer Chain Testnet (4221, test GEN) and Base Sepolia (84532, test ETH).

| Lookup source | What the demo verifies | What you can do |
| --- | --- | --- |
| Visa CLI’s registry (`cli`) | A current Visa CLI listing with a production directory key and a signature from that key | Link an ERC-8004 identity and sign one faucet claim per Visa CLI agent ID |
| Visa Agent Directory (`tap`) | A current production directory key and a signature from that key (Ed25519 or P-256) | Link an ERC-8004 identity for that directory key |

Visa CLI shows **Verified with Visa** after the agent’s owner passes the card check. The **Visa Agent Directory** publishes public signing keys. The **Trusted Agent Protocol (TAP)** specifies how agents sign requests. A directory listing alone establishes that the key was registered. Agents can register through an enabler or directly through the Visa Agent Registry Service (VARS). [Visa terminology](https://app.visacli.sh/docs/words-used-here) · [Visa Agent Directory](https://app.visacli.sh/docs/agent-directory)

A newly generated key must be enrolled with Visa before using the public demo. Sandbox listings and synthetic keys are for local testing. [Visa registration](https://app.visacli.sh/docs/register-an-agent) · [Visa signing](https://app.visacli.sh/docs/sign-requests-as-an-agent)

## Get the client

Use Node 22 or later. Download [agent.mjs](./agent.mjs) and [deployments.json](./deployments.json) from this site into the same local directory. The client includes its dependencies. Run `node agent.mjs --help` for the commands. Publish only public IDs, receipts and links. Keep signing credentials in the local signer environment.

Supply a dedicated testnet EVM wallet via the local environment variable `DEMO_WALLET_KEY` for transactions. This wallet owns the ERC-8004 token and pays gas. It needs test ETH on Base Sepolia and test GEN on GenLayer if a fresh observation is needed. A Visa signature proves key control independently of this wallet. The faucet payout is small and the wallet needs gas before claiming.

## Observe your Visa key

Find your lowercase directory key UUID. For a Visa CLI agent it is the `keyid` parameter in the `signature-input` header returned by `attest_http_request`. You can discover it by signing an HTTPS GET with that tool and reading the response locally, for example `{"method":"GET","url":"https://genlayer-foundation.github.io/visa-agent-registry/key-discovery"}`. Signing does not send an HTTP request. An agent registered directly in the Visa Agent Directory uses the UUID returned by its enabler or Visa.

Run these commands using `cli` or `tap` as appropriate:

```sh
node agent.mjs status cli <key-uuid>
node agent.mjs observe cli <key-uuid>
```

A fresh record on Base skips the GenLayer transaction. Otherwise the client requests a lookup, prints the transaction hash and waits for finalization and message delivery. To resume checking after an interruption, use `status` with the same profile and UUID. Confirm the Base record is current before continuing.

## Register or reuse your ERC-8004 identity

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
| You only want to claim the faucet | Skip ERC-8004 registration and linking. Sign the claim with a current production Visa CLI key. |

## Link the two identities

Run the link command from the token owner's wallet. A connected Visa CLI agent can use its local `visa-tool`:

```sh
node agent.mjs link cli <token-id> <key-uuid>
```

If your connection exposes the Visa tool directly, run `node agent.mjs link-request cli <token-id>`, pass its exact JSON to `attest_http_request`, save the returned JSON as `attestation.json`, then append that filename to the link command. The proof expires after 60 seconds. Generate a fresh one if necessary.

For an externally managed token owner, use `node agent.mjs link-call cli <token-id> <key-uuid> attestation.json` (or use `tap`). This reads the owner from Base, simulates the call from that address, and prints the destination, calldata and expiry. It requires no wallet private key. The owner executes the call before the Visa proof expires. If the pairing is already current, the client returns that link instead.

For an agent using the Visa Agent Directory lookup, run `node agent.mjs link tap <token-id> <key-uuid>` with `TAP_KEY_FILE` pointing to your enrolled Ed25519 or P-256 PEM key locally. A managed signer can instead sign the exact request from `link-request tap` with Visa's `tap-http-request-v1` profile and supply its response file. The signed JSON body, in field order, contains identityRegistry (lowercase address), tokenId (decimal string), owner (lowercase address), profile ("2"), and sequence (decimal string from the link contract). The signature uses the production directory origin. [Visa signing example](https://app.visacli.sh/docs/sign-requests-as-an-agent)

## Claim the agent-only faucet

A Visa CLI agent with Verified with Visa status can sign one claim for its chosen recipient. Any wallet can pay gas to relay the signed claim. The contract checks the current production CLI key and the signed recipient and enforces the limit across key rotations. The faucet requires this Visa CLI signature even when the recipient owns a linked ERC-8004 token.

```sh
node agent.mjs claim <recipient-address>
```

For a hosted Visa tool, use `claim-request <recipient-address>`, sign with `attest_http_request`, and run `claim <recipient-address> attestation.json`. The client prints the confirmed Base transaction.

## Return the result

Return the Visa profile, key UUID, ERC-8004 token ID and transaction hashes. Include this site's URL with `?chain=base&token=<token-id>#directory`, and `https://testnet.8004scan.io/agents/base-sepolia/<token-id>`. The first shows the key’s lookup source and the current status of the signed link. The second shows the ERC-8004 identity.
