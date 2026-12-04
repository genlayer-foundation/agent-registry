// Downloadable Node client for the read-only explorer. Transactions run in the agent's environment.
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { createPrivateKey } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createClient } from "genlayer-js";
import { testnetBradbury } from "genlayer-js/chains";
import {
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseAbi,
  parseEventLogs,
  zeroAddress,
} from "viem";
import { baseSepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { attest, claimArgs, claimRequest, identityRequest, visaProof } from "./faucet/proof.mjs";
import { keyAttestation } from "./tap-sign.mjs";
import { trialEvidence, trialRequest } from "./trial.mjs";
import { sponsorEndpoint, sponsoredLookup } from "./sponsored-lookup.mjs";
import { finalizedLookup, lookupReceipt, observe, reflectsLookup, temporaryRpcError } from "./observe.mjs";
import { clientFor, connect, identityAbi, keyId, linksAbi, parseTokenId, verifiedWithVisa } from "../explorer/registry.js";

const help = `Onchain Registry for Visa Agents · testnets only · Node 22+
  sandbox-register                     Enroll your public key using a Basis Theory test tenant
  status <cli|tap|sandbox> <key-id>    Read the observation and optional link on the selected chain
  sponsor <cli|tap|sandbox> <key-id> [--wait]  Ask a sponsor to pay for a public registry lookup
  identity-status <token-id>           Read whether a Base ERC-8004 identity has a current card-verified Visa link
  observe <cli|tap|sandbox> <key-id>   Request GenLayer verification and wait for the selected chain
  challenge <cli|tap|sandbox> <key-id> Recheck Visa even if a listing is current, using any gas wallet
  register "<agent name>"              Mint a Base Sepolia ERC-8004 identity to your wallet
  link-request <cli|tap> <token-id>    Print the request for your Visa signing tool
  link <cli|tap> <token-id> <key-uuid> [attestation.json]
  link-call <cli|tap> <token-id> <key-uuid> [attestation.json]
                                       Prepare calldata for the token owner's wallet
  issuer-status <issuer> <key-uuid> [claim-type hash]    Read issuer evidence and faucet trust
  claim-issuer <issuer> <recipient> <key-uuid> [attestation.json]    Claim the card tier with an issuer attestation
  trial-proof <task-id> <worker-address> <key-uuid>   Prove control of a production TAP key for a Taskmarket job
  relay-claim [tap|sandbox] <recipient> [<key-uuid>] [attestation.json]   Sponsor pays Base gas
  relay-claim-issuer <issuer> <recipient> <key-uuid> [attestation.json]
  claim-request <recipient>            Print the Visa CLI faucet signing request
  claim <recipient> [attestation.json]
  claim-request <tap|sandbox> <recipient>
  claim <tap|sandbox> <recipient> <key-uuid> [attestation.json]
  REGISTRY_NETWORK=source selects native test GEN. Base Sepolia pays bridged test GEN and uses ETH for gas.
  Set DEMO_WALLET_KEY only in your local environment for transactions.
  CLI signing uses visa-tool or the supplied attest_http_request response.
  TAP signing uses TAP_KEY_FILE, an attestation file, or TASKMARKET_BIN for a production faucet claim.
  Keep deployments.json beside this file. No repository checkout is required.`;
async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === "--help") return console.log(help);
  if (cmd === "sandbox-register") return import("./register-sandbox.mjs");
  const c = JSON.parse(await readFile(new URL("./deployments.json", import.meta.url)));
  if (c.base.chainId !== baseSepolia.id || c.source.chainId !== testnetBradbury.id)
    throw Error("Unexpected testnet configuration.");
  if (cmd === "sponsor") {
    const endpoint = process.env.REGISTRY_SPONSOR_URL || c.sponsorUrl;
    return sponsoredLookup(args, endpoint, (result) => console.log(JSON.stringify(result, null, 2)));
  }
  const name = process.env.REGISTRY_NETWORK || "base";
  if (!["base", "source"].includes(name)) throw Error("Choose base or source.");
  const net = c[name],
    chain = name === "base" ? baseSepolia : testnetBradbury;
  if (!net.registry) throw Error("Visa registry awaiting deployment.");
  const linkCommand = ["link", "link-request", "link-call"].includes(cmd);
  if ((linkCommand || cmd === "register" || cmd === "identity-status") && (!net.identityRegistry || !net.identityLinks))
    throw Error("ERC-8004 links awaiting deployment on this chain.");
  const client = clientFor(net),
    source = clientFor(c.source);
  if ((await client.getChainId()) !== chain.id) throw Error("Wrong RPC chain.");
  const view = (address, abi, functionName, params = []) =>
    client.readContract({ address, abi, functionName, args: params });
  const externalLink = (token) =>
    name === "base" && net.scan ? "https://testnet.8004scan.io/agents/base-sepolia/" + token : undefined;
  const credential = () => {
    if (!process.env.DEMO_WALLET_KEY)
      throw Error("Provide your dedicated testnet wallet through DEMO_WALLET_KEY locally.");
    return privateKeyToAccount(process.env.DEMO_WALLET_KEY);
  };
  const submit = async (call) => {
    const account = credential();
    const wallet = createWalletClient({ chain, account, transport: http(net.rpc) });
    const { request } = await client.simulateContract({ ...call, account });
    const hash = await wallet.writeContract(request);
    console.error(net.name, "transaction", hash);
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw Error("Transaction reverted: " + hash);
    return receipt;
  };
  const profile = { cli: 1, tap: 2, sandbox: 3 }[args[0]] || 0;
  const lookup = ["status", "observe", "challenge"].includes(cmd);
  if ((linkCommand || lookup) && !profile)
    throw Error("Choose cli, tap or sandbox.");
  if (linkCommand && profile === 3)
    throw Error("Sandbox test keys can claim the small payout. ERC-8004 links require a production key.");
  const uuid = (value) => {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value || ""))
      throw Error("Use a lowercase Visa directory key UUID.");
    return value;
  };
  const print = (data) =>
    console.log(JSON.stringify(data, (_, v) => (typeof v === "bigint" ? String(v) : v), 2));
  if (cmd === "identity-status") {
    const tokenId = parseTokenId(args[0]);
    const session = await connect(net);
    const link = await session.identity(tokenId);
    const record = link?.current ? await session.record(link.recordId) : null;
    const visaCard = verifiedWithVisa(link, record);
    const issuerCard = Boolean(link?.current && record?.evidence.issuerClaims.length);
    return print({
      chainId: net.chainId,
      identityRegistry: net.identityRegistry,
      tokenId,
      block: session.block.number,
      verifiedWithVisa: visaCard,
      trustedIssuerCardCheck: issuerCard,
      eligibleForCardTier: visaCard || issuerCard,
      link,
      record,
    });
  }
  if (cmd === "issuer-status") {
    const [issuer, kid, type] = args;
    if (type !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(type)) throw Error("Use a bytes32 claim type hash");
    return print(await (await connect(net)).issuerStatus(getAddress(issuer), keyId(2, uuid(kid)), type));
  }
  async function signature(request, kid, responseFile, source, body) {
    if (responseFile) return JSON.parse(await readFile(responseFile));
    if (source === 1) return attest(request);
    if (process.env.TASKMARKET_BIN && source === 2 && body !== undefined) {
      const dir = await mkdtemp(join(tmpdir(), "visa-faucet-"));
      try {
        const path = join(dir, "body.json");
        await writeFile(path, body, { mode: 0o600 });
        const env = { ...process.env };
        for (const name of [
          "DEMO_WALLET_KEY",
          "REGISTRY_DEPLOYER_KEY",
          "FAUCET_RELAYER_KEY",
          "IDENTITY_OWNER_KEY",
          "TAP_KEY_FILE",
        ])
          delete env[name];
        const response = JSON.parse(
          execFileSync(
            process.env.TASKMARKET_BIN,
            [
              "--network",
              "tempo",
              "tap",
              "sign-http",
              "--url",
              request.url,
              "--method",
              "POST",
              "--header",
              "accept:*/*",
              "--header",
              "content-type:application/json",
              "--body-file",
              path,
            ],
            { env, encoding: "utf8" },
          ),
        );
        if (
          !response.ok ||
          response.data.keyId !== kid ||
          response.data.origin !== new URL(request.url).origin
        )
          throw Error("Unexpected Taskmarket signer or origin");
        return { ok: true, request, headers: response.data.headers };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    if (!process.env.TAP_KEY_FILE)
      throw Error("Set TAP_KEY_FILE locally or supply a signer's attestation JSON.");
    return keyAttestation(
      request,
      kid,
      createPrivateKey(await readFile(process.env.TAP_KEY_FILE)),
      source === 3,
    );
  }
  if (cmd === "trial-proof") {
    const [job, worker, id] = args;
    const kid = uuid(id);
    const { request, body } = trialRequest(job, worker);
    const proof = trialEvidence(job, worker, await signature(request, kid, args[3], 2, body));
    if (proof.kid !== kid) throw Error("Another key signed the job proof.");
    const url = sponsorEndpoint(process.env.REGISTRY_SPONSOR_URL || c.sponsorUrl, "v1/trials/" + proof.encoded);
    const verified = await fetch(url, {redirect: "error", signal: AbortSignal.timeout(30000)});
    const result = await verified.json();
    if (!verified.ok || result.verified !== true) throw Error(result.error || "Verification unavailable.");
    return print({ proofUrl: url.href, ...result });
  }
  if (lookup) {
    const kid = profile === 1 && /^[A-Za-z0-9_-]{43}$/.test(args[1] || "") ? args[1] : uuid(args[1]),
      id = keyId(profile, kid);
    const status = async () => {
      const session = await connect(net);
      const record = await session.record(id);
      const link = record && net.identityLinks ? await session.identityForRecord(record) : null;
      return { record, identity: link };
    };
    let result = await status();
    if (cmd === "status" || (cmd === "observe" && result.record?.current)) return print(result);
    if ((await source.getChainId()) !== testnetBradbury.id) throw Error("Wrong GenLayer RPC");
    if (!c.verifier || !c.source.scan)
      throw Error(
        "The local fixture supplies its own observations. Use the public deployment for live Visa lookups.",
      );
    const gl = createClient({ chain: testnetBradbury, endpoint: c.source.rpc, account: credential() });
    const hash = await observe(gl, source, c, profile, kid, BigInt(process.env.RELAY_BUDGET_WEI || 0));
    console.error("GenLayer verification submitted", hash, ". Keep this hash. Use status to resume reading.");
    const receipt = await lookupReceipt(gl, hash);
    if (receipt.txExecutionResultName !== "FINISHED_WITH_RETURN" && Number(receipt.txExecutionResult) !== 1)
      throw Error("GenLayer verification failed: " + hash);
    const verified = finalizedLookup(receipt, c, profile, kid);
    for (let i = 0; i < 180; i++) {
      try {
        result = await status();
      } catch (error) {
        if (!temporaryRpcError(error)) throw error;
        result = null;
      }
      if (reflectsLookup(result?.record, verified))
        return print({ transaction: hash, lookup: verified.observation.keyType ? "Listed" : "Unlisted", ...result });
      await sleep(10000);
    }
    throw Error("The finalized result is pending on " + net.name + ". Use status to check again.");
  }
  if (cmd === "register") {
    const name = args[0]?.trim();
    if (!name || name.length > 100) throw Error("Supply a public display name (1–100 characters).");
    const registerAbi = parseAbi(["function register(string agentURI) returns (uint256)"]);
    const owner = credential().address;
    const metadata = {
      type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
      name,
      description: "Agent participating in the Onchain Registry for Visa Agents demo.",
      services: [],
      active: true,
    };
    const uri = "data:application/json;base64," + Buffer.from(JSON.stringify(metadata)).toString("base64");
    const receipt = await submit({
      address: net.identityRegistry,
      abi: registerAbi,
      functionName: "register",
      args: [uri],
    });
    const mint = parseEventLogs({ abi: identityAbi, eventName: "Transfer", logs: receipt.logs }).find(
      (l) =>
        getAddress(l.address) === getAddress(net.identityRegistry) &&
        l.args.from === zeroAddress &&
        l.args.to === owner,
    );
    if (!mint) throw Error("Inspect the registration receipt for the token ID.");
    return print({
      tokenId: mint.args.tokenId,
      owner,
      explorer: externalLink(mint.args.tokenId),
    });
  }
  const proofStruct =
    "struct Proof { uint64 created; uint64 expires; bytes32 nonce; bool capitalizedAlgorithm; bytes32 r; bytes32 s; }";
  if (linkCommand) {
    const tokenId = parseTokenId(args[1]);
    const [owner, sequence, registry, identities] = await Promise.all([
      view(net.identityRegistry, identityAbi, "ownerOf", [tokenId]),
      view(net.identityLinks, linksAbi, "sequence", [tokenId]),
      view(net.identityLinks, linksAbi, "registry"),
      view(net.identityLinks, linksAbi, "identityRegistry"),
    ]);
    if (getAddress(net.registry) !== registry || getAddress(net.identityRegistry) !== identities)
      throw Error("Registry configuration mismatch.");
    const req = identityRequest(net, tokenId, owner, sequence, profile);
    if (cmd === "link-request") return print(req);
    if (cmd === "link" && credential().address !== owner)
      throw Error("Submit from the ERC-8004 owner's wallet or use link-call to prepare its transaction.");
    const kid = uuid(args[2]);
    const session = await connect(net);
    const record = await session.record(keyId(profile, kid));
    if (!record?.current || record.observation.directory !== 1)
      throw Error("Observe an active production key first.");
    const existing = await session.identity(tokenId);
    if (existing?.current && existing.recordId === record.id) return print(existing);
    const response = await signature(req, kid, args[3], profile);
    const [signedKid, proof] = visaProof(req, response);
    if (signedKid !== kid) throw Error("Different Visa key signed the request.");
    const call = {
      address: net.identityLinks,
      abi: parseAbi([proofStruct, "function link(uint256,uint8,string,Proof)"]),
      functionName: "link",
      args: [tokenId, profile, kid, proof],
    };
    if (cmd === "link-call") {
      await client.simulateContract({ ...call, account: owner });
      return print({
        chainId: net.chainId,
        from: owner,
        to: call.address,
        value: "0",
        data: encodeFunctionData(call),
        expires: proof.expires,
      });
    }
    await submit(call);
    return print({
      identity: await (await connect(net)).identity(tokenId),
      explorer: externalLink(tokenId),
    });
  }
  const relay = cmd === "relay-claim" || cmd === "relay-claim-issuer";
  if (relay && name !== "base") throw Error("Claim sponsorship is available on Base Sepolia.");
  if (relay || ["claim", "claim-request", "claim-issuer"].includes(cmd)) {
    const issuer = cmd.endsWith("-issuer") ? getAddress(args[0]) : null;
    const directory = profile === 2 || profile === 3;
    const signingProfile = issuer ? 2 : profile || 1;
    const recipient = getAddress(args[profile || issuer ? 1 : 0]);
    const pools = name === "source" ? net : c;
    const address = directory ? pools.directoryFaucet : pools.faucet;
    if (!address) throw Error("The requested faucet tier is awaiting deployment.");
    const req = claimRequest(
      "https://genlayer-foundation.github.io/faucets/" +
        net.chainId +
        "/" +
        address.toLowerCase() +
        "/claims",
      recipient,
    );
    if (cmd === "claim-request") return print(req);
    const kid = directory || issuer ? uuid(args[2]) : undefined;
    const abi = parseAbi([
      proofStruct,
      directory ? "function claim(uint8,string,address,Proof)" : "function claim(string,address,Proof)",
      "function claimWithIssuer(address,string,address,Proof)",
      "function registry() view returns (address)",
      "function drip() view returns (uint256)",
      "function claimed(bytes32) view returns (bool)",
      "event Claimed(bytes32 indexed agentHash,address indexed recipient,bytes32 indexed recordId,uint256 amount)",
    ]);
    if (!relay) credential();
    const tokenAbi = parseAbi([
      "function payoutToken() view returns (address)",
      "function balanceOf(address) view returns (uint256)",
      "event Transfer(address indexed from,address indexed to,uint256 value)",
    ]);
    const token = net.payoutToken;
    if (name === "base" && (!token || token === zeroAddress))
      throw Error("The Base GEN payout token is missing.");
    const [registry, amount, balance, asset] = await Promise.all([
      view(address, abi, "registry"),
      view(address, abi, "drip"),
      token ? view(token, tokenAbi, "balanceOf", [address]) : client.getBalance({ address }),
      token ? view(address, tokenAbi, "payoutToken") : zeroAddress,
    ]);
    if (getAddress(registry) !== getAddress(net.registry)) throw Error("Faucet uses a different registry.");
    if (token && getAddress(asset) !== getAddress(token))
      throw Error("Faucet uses a different payout token.");
    if (balance < amount) throw Error("The selected faucet needs more test funds.");
    if (issuer) {
      const evidence = await (await connect(net)).issuerStatus(issuer, keyId(2, kid));
      if (!evidence.trusted || !evidence.current)
        throw Error("No current card check from this trusted issuer");
    }
    if (directory) {
      const { record } = await connect(net);
      const listing = await record(keyId(profile, kid));
      if (!listing?.current || listing.observation.directory !== (profile === 3 ? 2 : 1))
        throw Error("This key is ineligible. Check its listing before signing.");
      if (await view(address, abi, "claimed", [keccak256(listing.observation.publicKey)]))
        throw Error("This directory key has already claimed on this chain.");
    }
    // Prepare the chain state first. Only simulation and submission need the signed proof.
    const response = await signature(
      req,
      kid,
      args[directory || issuer ? 3 : profile ? 2 : 1],
      signingProfile,
      JSON.stringify({ recipient: recipient.toLowerCase() }),
    );
    const params = claimArgs(req, recipient, response);
    if ((directory || issuer) && params[0] !== kid)
      throw Error("Different directory key signed the request.");
    let receipt;
    if (relay) {
      const url = sponsorEndpoint(process.env.REGISTRY_SPONSOR_URL || c.sponsorUrl, "v1/claims");
      const payload = { profile: issuer ? "issuer" : directory ? args[0] : "cli", recipient, attestation: response };
      if (issuer) payload.issuer = issuer;
      const res = await fetch(url, {method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
        headers: { "content-type": "application/json" }, body: JSON.stringify(payload)});
      const result = await res.json();
      if (!res.ok || !/^0x[0-9a-f]{64}$/.test(result.transaction)) throw Error(result.error || "Unexpected claim sponsor response.");
      console.error("Sponsored Base claim", result.transaction);
      receipt = await client.waitForTransactionReceipt({ hash: result.transaction });
      if (receipt.status !== "success") throw Error("Sponsored claim reverted: " + result.transaction);
    } else receipt = await submit({
      address,
      abi,
      functionName: issuer ? "claimWithIssuer" : "claim",
      args: issuer ? [issuer, ...params] : directory ? [profile, ...params] : params,
    });
    const paid = parseEventLogs({ abi, eventName: "Claimed", logs: receipt.logs }).find(
      (log) =>
        getAddress(log.address) === getAddress(address) &&
        log.args.recipient === recipient &&
        log.args.recordId === keyId(signingProfile, params[0]),
    );
    if (!paid) throw Error("Missing matching payout event in " + receipt.transactionHash);
    if (token) {
      const transferred = parseEventLogs({ abi: tokenAbi, eventName: "Transfer", logs: receipt.logs }).some(
        (log) =>
          getAddress(log.address) === getAddress(token) &&
          log.args.from === getAddress(address) &&
          log.args.to === recipient &&
          log.args.value === paid.args.amount,
      );
      if (!transferred) throw Error("Missing GEN transfer in " + receipt.transactionHash);
    }
    return print({
      chainId: net.chainId,
      recipient,
      asset: "GEN",
      token: token || null,
      amountWei: paid.args.amount,
      transaction: receipt.transactionHash,
    });
  }
  throw Error(help);
}
main().catch((error) => {
  console.error(error.shortMessage || error.message);
  process.exitCode = 1;
});
