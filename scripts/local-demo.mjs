import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { promisify } from "node:util";
import { baseChain, baseClaims } from "../sponsor/base-claims.mjs";
import { openLedger } from "../sponsor/sqlite.mjs";
import { lookupServer } from "../sponsor/http.mjs";
import { checkTrial } from "../sponsor/trial.mjs";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createWalletClient,
  defineChain,
  http,
  keccak256,
  pad,
  parseEther,
  parseEventLogs,
  zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { keyAttestation } from "../examples/tap-sign.mjs";
import { claimArgs, claimRequest, identityRequest, visaProof } from "../examples/faucet/proof.mjs";
import { cardVerifiedType, clientFor, connect, identityAbi, keyId } from "../explorer/registry.js";
import { finalizedLookup, reflectsLookup } from "../examples/observe.mjs";

const children = [];
function stop() {
  for (const p of children) p.kill();
}
process.on("exit", stop);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));
const tmp = await mkdtemp(resolve(tmpdir(), "visa-agent-demo-"));
const artifact = async (file, name) => JSON.parse(await readFile("out/" + file + ".sol/" + name + ".json"));
const [mail, source, mirror, faucet, identities, links, directoryFaucet, issuerClaims] = await Promise.all([
  artifact("AgentRegistry.t", "MailboxFixture"),
  artifact("AgentRegistry", "GenLayerAgentRegistry"),
  artifact("AgentRegistry", "RemoteAgentRegistryWithISM"),
  artifact("VisaCardFaucet", "VisaCardFaucet"),
  artifact("IdentityFixture", "IdentityFixture"),
  artifact("VisaIdentityLinks", "VisaIdentityLinks"),
  artifact("VisaDirectoryFaucet", "VisaDirectoryFaucet"),
  artifact("VisaIssuerClaims", "VisaIssuerClaims"),
]);
const forkBase = process.argv.includes("--base-fork");
const testnet = JSON.parse(await readFile(new URL("../deployments/testnet.json", import.meta.url)));
async function network(name, id) {
  const available = createServer();
  available.listen(0, "127.0.0.1");
  await once(available, "listening");
  const port = available.address().port;
  await new Promise((done) => available.close(done));
  const child = spawn(
    "anvil",
    [
      "--silent",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--chain-id",
      String(id),
      ...(id === 84532 ? ["--network", "optimism"] : []),
      ...(id === 84532 && forkBase ? ["--fork-url", process.env.BASE_SEPOLIA_RPC || testnet.base.rpc] : []),
    ],
    { stdio: "ignore" },
  );
  children.push(child);
  const c = { name, chainId: id, rpc: "http://127.0.0.1:" + port, scan: null };
  const chain = defineChain({
    id,
    name,
    nativeCurrency: { name: "Test Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [c.rpc] } },
  });
  const reader = clientFor(c);
  let accounts;
  for (let i = 0; i < 150 && !accounts; i++) {
    if (child.exitCode !== null) throw Error("Anvil could not start on loopback");
    try {
      accounts = await reader.request({ method: "eth_accounts" });
    } catch {
      await sleep(100);
    }
  }
  assert.equal(await reader.getChainId(), id);
  const writer = createWalletClient({ chain, transport: http(c.rpc), account: accounts[0] });
  const receipt = async (hash) => {
    const r = await reader.waitForTransactionReceipt({ hash });
    assert.equal(r.status, "success");
    return r;
  };
  const deploy = async (a, args, value = 0n) =>
    (await receipt(await writer.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, value })))
      .contractAddress;
  const call = (address, a, functionName, args = []) =>
    reader.readContract({ address, abi: a.abi, functionName, args });
  const send = async (address, a, functionName, args, account = accounts[0]) => {
    const { request } = await reader.simulateContract({
      address,
      abi: a.abi,
      functionName,
      args,
      account,
    });
    return receipt(await writer.writeContract(request));
  };
  return { c, accounts, reader, writer, receipt, deploy, call, send };
}

try {
  const [g, b] = await Promise.all([
    network("GenLayer · local demo", 4221),
    network(forkBase ? "Base Sepolia · local fork" : "Base Sepolia · local demo", 84532),
  ]);
  const ghost = g.accounts[1];
  const outbound = await g.deploy(mail, []),
    inbound = await b.deploy(mail, []);
  g.c.registry = await g.deploy(source, [g.accounts[0], 0n, outbound]);
  // The local mailbox also provides a contract address for the fixture ISM getter.
  b.c.registry = await b.deploy(mirror, [b.accounts[0], 0n, inbound, 4221, g.c.registry, inbound]);
  await g.send(g.c.registry, source, "setVerifier", [ghost, true]);
  await b.send(b.c.registry, mirror, "setVerifier", [ghost, true]);
  await g.send(g.c.registry, source, "setMirror", [84532, b.c.registry]);
  const drip = parseEther("10");
  const gen = await artifact("GenTokenFixture", "GenTokenFixture");
  b.c.payoutToken = await b.deploy(gen, [parseEther("110")]);
  for (const n of [g, b]) n.c.issuerClaims = await n.deploy(issuerClaims, [n.c.registry]);
  const f = await b.deploy(faucet, [b.c.registry, drip, zeroAddress, b.c.payoutToken, b.c.issuerClaims]);
  b.c.cardFaucet = f;
  const small = drip / 10n;
  const directoryPool = await b.deploy(directoryFaucet, [b.c.registry, small, zeroAddress, b.c.payoutToken]);
  await b.send(b.c.payoutToken, gen, "transfer", [f, 10n * drip]);
  await b.send(b.c.payoutToken, gen, "transfer", [directoryPool, 10n * small]);
  const genBalance = (who, blockNumber) => b.reader.readContract({
    address: b.c.payoutToken, abi: gen.abi, functionName: "balanceOf", args: [who], blockNumber,
  });
  g.c.faucet = await g.deploy(
    faucet,
    [g.c.registry, drip, zeroAddress, zeroAddress, g.c.issuerClaims],
    10n * drip,
  );
  g.c.cardFaucet = g.c.faucet;
  g.c.directoryFaucet = await g.deploy(directoryFaucet, [g.c.registry, small, zeroAddress, zeroAddress], 10n * small);
  const kid = "11111111-2222-4333-8444-555555555555";
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  const thumbprint = createHash("sha256")
    .update(JSON.stringify({ crv: "Ed25519", kty: "OKP", x: jwk.x }))
    .digest("base64url");
  const listing = {
    id: "local-demo-agent",
    isActive: true,
    keys: [
      {
        id: kid,
        agentId: "local-demo-agent",
        jkt: thumbprint,
        status: "active",
        algorithm: "ed25519",
        expirationDate: null,
        publicKey: Buffer.from(publicKey.export({ type: "spki", format: "pem" })).toString("base64"),
        directory: { directoryOrigin: "https://agenticdirectory.visa.com" },
      },
    ],
  };
  async function observe(id, doc, destination, profile = 1) {
    const output = resolve(tmp, "callback");
    const timestamp = (await g.reader.getBlock()).timestamp;
    const input = {
      registry: g.c.registry,
      datetime: new Date(Number(timestamp) * 1000).toISOString(),
      kid: id,
      listing: doc,
      profile,
      destination,
      output,
    };
    execFileSync(
      process.env.PYTHON || resolve(".venv/bin/python"),
      ["-m", "pytest", "-q", "../test/export_callback.py"],
      {
        cwd: resolve("verifier"),
        env: { ...process.env, GENVM_VERSION: "v0.6.0-rc17", REGISTRY_DEMO_INPUT: JSON.stringify(input) },
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
    const data = await readFile(output, "utf8");
    await g.receipt(
      await g.writer.sendTransaction({
        account: ghost,
        to: g.c.registry,
        data,
        value: destination ? 7n : 0n,
      }),
    );
    if (destination) {
      assert.equal(await g.call(outbound, mail, "domain"), destination);
      assert.equal(
        (await g.call(outbound, mail, "recipient")).toLowerCase(),
        pad(b.c.registry).toLowerCase(),
      );
      const sender = await g.call(outbound, mail, "sender"),
        body = await g.call(outbound, mail, "body");
      const delivery = await b.send(inbound, mail, "deliver", [b.c.registry, 4221, sender, body]);
      console.log("Local mirror delivery", delivery.transactionHash);
      return finalizedLookup({ messages: [{ recipient: g.c.registry, data, onAcceptance: false }] },
        { source: g.c, base: b.c }, profile, id);
    }
  }
  await observe(kid, listing, 84532);
  await observe(thumbprint, listing, 0);
  const src = await connect(g.c),
    dst = await connect(b.c);
  assert.equal((await src.page(0)).count, 2n);
  assert.equal((await dst.page(0)).count, 1n);
  assert.equal(await dst.record(keyId(1, thumbprint)), null);
  const recordId = keyId(1, kid);
  assert.deepEqual(await src.record(recordId), await dst.record(recordId));
  assert.equal((await dst.record(recordId)).current, true);
  console.log("Explorer returned two GenLayer keys and one mirrored key at pinned blocks.");

  b.c.identityRegistry = forkBase ? testnet.base.identityRegistry : await b.deploy(identities, []);
  b.c.identityLinks = await b.deploy(links, [b.c.registry, b.c.identityRegistry]);
  const owner = b.accounts[2],
    otherOwner = b.accounts[3];
  const erc8004 = { abi: identityAbi };
  const mint = async () => {
    const tx = await b.send(b.c.identityRegistry, erc8004, "register", [], owner);
    return parseEventLogs({ abi: identityAbi, eventName: "Transfer", logs: tx.logs }).find(
      (log) =>
        log.address.toLowerCase() === b.c.identityRegistry.toLowerCase() && log.args.from === zeroAddress,
    ).args.tokenId;
  };
  const tokenId = await mint();
  async function signedLink(token, signer = privateKey) {
    const sequence = await b.call(b.c.identityLinks, links, "sequence", [token]);
    const req = identityRequest(b.c, token, owner, sequence);
    return [token, 1, ...visaProof(req, keyAttestation(req, kid, signer))];
  }
  const linkCall = (args, account = owner) => b.send(b.c.identityLinks, links, "link", args, account);
  const proof = await signedLink(tokenId);
  await assert.rejects(linkCall(proof, otherOwner), /only identity owner/);
  await assert.rejects(
    linkCall(await signedLink(tokenId, generateKeyPairSync("ed25519").privateKey)),
    /invalid signature/,
  );
  const secondId = await mint();
  await assert.rejects(linkCall([secondId, ...proof.slice(1)]), /invalid signature/);
  await linkCall(proof);
  const snapshot = await connect(b.c);
  assert.deepEqual(await snapshot.identityForAgent(listing.id), await snapshot.identity(tokenId));
  assert.equal((await snapshot.identity(tokenId)).current, true);
  assert.equal((await snapshot.identity(tokenId)).recordId, recordId);
  assert.equal(await snapshot.identity(secondId), null);
  await assert.rejects(linkCall(proof), /invalid signature/);
  await b.send(b.c.identityRegistry, erc8004, "transferFrom", [owner, otherOwner, tokenId], owner);
  assert.equal((await (await connect(b.c)).identity(tokenId)).current, false);
  await linkCall(await signedLink(secondId));
  assert.equal(await (await connect(b.c)).identity(tokenId), null);
  await b.send(b.c.identityLinks, links, "unlink", [secondId], owner);
  assert.equal(await (await connect(b.c)).identityForAgent(listing.id), null);
  await linkCall(await signedLink(secondId));
  await b.send(b.c.registry, mirror, "setVerifier", [ghost, false]);
  assert.equal((await (await connect(b.c)).identity(secondId)).current, false);
  await b.send(b.c.registry, mirror, "setVerifier", [ghost, true]);
  assert.equal((await (await connect(b.c)).identity(secondId)).current, true);
  console.log(
    "Linked",
    listing.id,
    "to ERC-8004 ID",
    String(secondId),
    forkBase ? "on a local fork of the official Base Sepolia registry." : "on the offline Base fixture.",
  );

  const tapKid = "22222222-3333-4444-8555-666666666666";
  const tap = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  await observe(
    tapKid,
    {
      agent: { agentType: "known" },
      key: {
        id: tapKid,
        status: "active",
        algorithm: "ecdsa-p256-sha256",
        publicKeyJwk: tap.publicKey.export({ format: "jwk" }),
        expirationDate: "2099-01-01T00:00:00Z",
      },
    },
    84532,
    2,
  );
  const tapId = await mint();
  const tapReq = identityRequest(b.c, tapId, owner, 0n, 2);
  const tapProof = visaProof(tapReq, keyAttestation(tapReq, tapKid, tap.privateKey));
  await linkCall([tapId, 2, ...tapProof]);
  const tapSnapshot = await connect(b.c);
  const tapRecord = await tapSnapshot.record(keyId(2, tapKid));
  assert.equal((await tapSnapshot.identityForRecord(tapRecord)).tokenId, tapId);
  assert.equal((await tapSnapshot.identity(tapId)).current, true);
  // The same signing key in both Visa environments still gets one directory-tier payout.
  await observe(
    tapKid,
    {
      agent: { agentType: "known" },
      key: {
        id: tapKid,
        status: "active",
        algorithm: "ecdsa-p256-sha256",
        publicKeyJwk: tap.publicKey.export({ format: "jwk" }),
        expirationDate: "2099-01-01T00:00:00Z",
      },
    },
    84532,
    3,
  );
  const sandboxRecord = await (await connect(b.c)).record(keyId(3, tapKid));
  assert.equal(sandboxRecord.observation.directory, 2);
  const dirReq = claimRequest(
    "https://genlayer-foundation.github.io" + (await b.call(directoryPool, directoryFaucet, "claimPath")),
    owner,
  );
  const smallClaim = (profile, sandbox) => [
    profile,
    ...claimArgs(dirReq, owner, keyAttestation(dirReq, tapKid, tap.privateKey, sandbox)),
  ];
  // Match Taskmarket sign-http's signature label, covered fields and 16-byte base64url nonce.
  const standard = keyAttestation(dirReq, tapKid, tap.privateKey);
  const nonce = Buffer.alloc(16, 0xfb).toString("base64url");
  const input = standard.headers["signature-input"].slice("sig2=".length).replace(/nonce="[^"]+"/, 'nonce="' + nonce + '"');
  const audience = new URL(dirReq.url);
  const message = [
    '"@method": POST', '"@scheme": https', '"@authority": ' + audience.host, '"@path": ' + audience.pathname,
    '"@query": ?', '"content-digest": ' + standard.headers["content-digest"], '"accept": */*',
    '"content-type": application/json', '"signature-agent": "https://agenticdirectory.visa.com"', '"@signature-params": ' + input,
  ].join("\n");
  const raw = sign("sha256", Buffer.from(message), {key:tap.privateKey, dsaEncoding:"ieee-p1363"});
  const shortAttestation = {ok:true, request:dirReq, headers:{"Signature-Input":"sig1="+input, Signature:"sig1=:"+raw.toString("base64")+":"}};
  const shortArgs = claimArgs(dirReq, owner, shortAttestation);
  await b.reader.simulateContract({address:directoryPool,abi:directoryFaucet.abi,functionName:"claim",args:[2,...shortArgs]});
  const sendSmall = (args) => b.send(directoryPool, directoryFaucet, "claim", args, otherOwner);
  const beforeChallenge = await Promise.all([g, b].map(n => n.reader.request({ method: "evm_snapshot" })));
  const unlisted = await observe(tapKid, { agent: { agentType: "known" }, key: { id: tapKid, status: "revoked" } }, 84532, 3);
  assert.equal(reflectsLookup(sandboxRecord, unlisted), false);
  for (const n of [g, b]) {
    const r = await (await connect(n.c)).record(keyId(3, tapKid));
    assert.equal(r.status, "Unlisted");
    assert.equal(reflectsLookup(r, unlisted), true);
  }
  await assert.rejects(sendSmall(smallClaim(3, true)), /ineligible key/);
  for (const [i, n] of [g, b].entries())
    await n.reader.request({ method: "evm_revert", params: [beforeChallenge[i]] });
  await assert.rejects(sendSmall(smallClaim(2, true)), /invalid signature/);
  await assert.rejects(sendSmall(smallClaim(3, false)), /invalid signature/);
  const beforeSmall = await b.reader.request({ method: "evm_snapshot" });
  const starting = await genBalance(owner);
  const smallReceipt = await sendSmall(smallClaim(3, true));
  assert.equal(
    await genBalance(owner, smallReceipt.blockNumber),
    starting + small,
  );
  await assert.rejects(sendSmall(smallClaim(2, false)), /already claimed/);
  await b.reader.request({ method: "evm_revert", params: [beforeSmall] });
  const unpaidDirectory = await b.reader.request({ method: "evm_snapshot" });
  await sendSmall(smallClaim(2, false));
  await assert.rejects(sendSmall(smallClaim(3, true)), /already claimed/);
  if (process.argv.includes("--check"))
    await b.reader.request({ method: "evm_revert", params: [unpaidDirectory] });
  await assert.rejects(
    b.reader.simulateContract({
      address: f,
      abi: faucet.abi,
      functionName: "claim",
      args: [tapKid, owner, tapProof[1]],
    }),
    /ineligible key/,
  );
  console.log(
    "Linked a distinct P-256 TAP key to ERC-8004 ID",
    String(tapId),
    "and checked both faucet amounts, cross-environment replay and the Visa CLI claim entry point.",
  );

  const authority = await b.call(f, faucet, "AUTHORITY");
  const path = await b.call(f, faucet, "claimPath");
  const recipient = b.accounts[5];
  const request = claimRequest("https://" + authority + path, recipient);
  const before = await genBalance(recipient);
  const attestation = keyAttestation(request, kid, privateKey);
  const args = claimArgs(request, recipient, attestation);
  const relayer = b.accounts[7];
  const options = { address: f, abi: faucet.abi, functionName: "claim", account: relayer };
  const simulate = (args) => b.reader.simulateContract({ ...options, args });
  await assert.rejects(simulate([kid, b.accounts[6], args[2]]), /invalid signature/);
  const other = generateKeyPairSync("ed25519");
  await assert.rejects(
    simulate(claimArgs(request, recipient, keyAttestation(request, kid, other.privateKey))),
    /invalid signature/,
  );
  const unpaid = await b.reader.request({ method: "evm_snapshot" });
  const checked = await simulate(args);
  const paid = await b.receipt(await b.writer.writeContract(checked.request));
  assert.equal(
    await genBalance(recipient, paid.blockNumber),
    before + drip,
  );
  await assert.rejects(simulate(args), /already claimed/);
  console.log(
    "Faucet contract verified Ed25519 and transferred 10 GEN from an unrelated relayer's transaction.",
    "Gas used:",
    String(paid.gasUsed),
    "Transaction:",
    paid.transactionHash,
  );
  if (process.argv.includes("--check")) {
    // Exercise the standalone download from a directory without a checkout or node_modules.
    await b.reader.request({ method: "evm_revert", params: [unpaid] });
    const runner = resolve(tmp, "agent.mjs"),
      manifest = resolve(tmp, "deployments.json");
    await writeFile(
      manifest,
      JSON.stringify({ source: g.c, base: b.c, faucet: f, directoryFaucet: directoryPool }),
    );
    execFileSync(process.execPath, ["scripts/explorer.mjs"], {
      env: { ...process.env, REGISTRY_EXPLORER_OUT: tmp, REGISTRY_DEPLOYMENTS: manifest },
    });
    const walletKey = generatePrivateKey(),
      account = privateKeyToAccount(walletKey);
    const signingFile = resolve(tmp, "local-test-signer.pem");
    await writeFile(signingFile, tap.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    await b.receipt(await b.writer.sendTransaction({ to: account.address, value: parseEther("1") }));
    await g.receipt(await g.writer.sendTransaction({ to: account.address, value: parseEther("1") }));
    const invokeOn = (network, ...commands) =>
      JSON.parse(
        execFileSync(process.execPath, [runner, ...commands], {
          cwd: tmp,
          encoding: "utf8",
          env: { ...process.env, REGISTRY_NETWORK: network, DEMO_WALLET_KEY: walletKey, TAP_KEY_FILE: signingFile },
          stdio: ["ignore", "pipe", "inherit"],
        }),
      );
    const invoke = (...commands) => invokeOn("base", ...commands);
    const firstIdentity = invoke("register", "First agent in the same wallet");
    const registered = invoke("register", "Local demo agent");
    assert.notEqual(firstIdentity.tokenId, registered.tokenId);
    const id = String(registered.tokenId),
      signed = resolve(tmp, "attestation.json");
    assert.equal(invoke("identity-status", id).verifiedWithVisa, false);
    const cardId = String(firstIdentity.tokenId);
    const cardRequest = invoke("link-request", "cli", cardId);
    await writeFile(signed, JSON.stringify(keyAttestation(cardRequest, kid, privateKey)));
    invoke("link", "cli", cardId, kid, signed);
    assert.equal(invoke("identity-status", cardId).verifiedWithVisa, true);
    const linkRequest = invoke("link-request", "tap", id);
    await writeFile(signed, JSON.stringify(keyAttestation(linkRequest, tapKid, tap.privateKey)));
    const prepared = invoke("link-call", "tap", id, tapKid, signed);
    assert.equal(prepared.from, account.address);
    assert.equal(prepared.to, b.c.identityLinks);
    assert.equal(prepared.chainId, b.c.chainId);
    assert.ok(prepared.data.startsWith("0x") && prepared.data.length > 10);
    assert.equal(invoke("link", "tap", id, tapKid, signed).identity.current, true);
    assert.equal(invoke("status", "tap", tapKid).identity.tokenId, id);
    assert.equal(invoke("identity-status", id).verifiedWithVisa, false);
    const payout = invoke("claim-request", recipient);
    await writeFile(signed, JSON.stringify(keyAttestation(payout, kid, privateKey)));
    const payoutResult = invoke("claim", recipient, signed);
    assert.equal(payoutResult.recipient.toLowerCase(), recipient.toLowerCase());
    assert.equal(payoutResult.amountWei, String(drip));
    const issuer = b.accounts[7];
    const productionKey = keyId(2, tapKid);
    const subject = keccak256("0x01");
    await b.send(
      b.c.issuerClaims,
      issuerClaims,
      "attest",
      [
        productionKey,
        keccak256(tapRecord.observation.publicKey),
        cardVerifiedType,
        subject,
        (await b.reader.getBlock()).timestamp + 3600n,
      ],
      issuer,
    );
    assert.equal(invoke("issuer-status", issuer, tapKid).trusted, false);
    await b.send(f, faucet, "setTrustedIssuer", [issuer, true]);
    const issuerIdentity = invoke("identity-status", id);
    assert.equal(issuerIdentity.verifiedWithVisa, false);
    assert.equal(issuerIdentity.trustedIssuerCardCheck, true);
    assert.equal(issuerIdentity.eligibleForCardTier, true);
    const issuerPayout = invoke("claim-issuer", issuer, recipient, tapKid);
    assert.equal(issuerPayout.amountWei, String(drip));
    await b.send(b.c.issuerClaims, issuerClaims, "revoke", [productionKey, cardVerifiedType], issuer);
    assert.equal(invoke("identity-status", id).eligibleForCardTier, false);
    // A standalone worker starts with zero ETH and only its Visa signer. Exercise the real relay and faucet.
    if (!forkBase) {
      // Provide the OP gas oracle's getL1Fee result on the isolated chain.
      await b.reader.request({method: "anvil_setCode", params: ["0x420000000000000000000000000000000000000F", "0x600160005260206000f3"]});
    }
    const empty = privateKeyToAccount(generatePrivateKey()).address;
    const config = { base: b.c, faucet: f, directoryFaucet: directoryPool };
    const sponsor = baseChain(config, walletKey, parseEther("0.02"));
    const ledger = openLedger(":memory:", sponsor.identity);
    const server = lookupServer(null, baseClaims(config, sponsor, ledger), encoded => checkTrial(b.c, encoded));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const url = "http://127.0.0.1:" + server.address().port;
      const run = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, [runner, ...args], {
        cwd: tmp, env: {...process.env, DEMO_WALLET_KEY: "", REGISTRY_NETWORK: "base", REGISTRY_SPONSOR_URL: url, TAP_KEY_FILE: signingFile},
      })).stdout);
      const trial = await run("trial-proof", "0x" + "12".repeat(32), empty, tapKid);
      assert.equal(trial.verified, true);
      assert.equal(trial.worker, empty);
      assert.equal(await b.reader.getBalance({address: empty}), 0n);
      const sandboxPayout = await run("relay-claim", "sandbox", empty, tapKid);
      assert.equal(sandboxPayout.amountWei, String(small));
      assert.equal((await b.reader.getTransaction({hash: sandboxPayout.transaction})).from.toLowerCase(), account.address.toLowerCase());
      assert.equal(await b.reader.getBalance({address: empty}), 0n);
      await assert.rejects(run("relay-claim", "sandbox", empty, tapKid), /already claimed/);
    } finally { await new Promise(done => server.close(done)); ledger.close(); }
    const nativePayout = invokeOn("source", "claim", "sandbox", recipient, tapKid);
    assert.equal(nativePayout.amountWei, String(parseEther("1")));
    assert.equal(nativePayout.chainId, 4221);
    const nativeRequest = invokeOn("source", "claim-request", recipient);
    await writeFile(signed, JSON.stringify(keyAttestation(nativeRequest, kid, privateKey)));
    assert.equal(invokeOn("source", "claim", recipient, signed).amountWei, String(parseEther("10")));
    console.log(
      "The downloadable client registered, linked a production identity, and confirmed both faucet tiers on both chains.",
    );
  }
  if (process.argv.includes("--live-sample")) {
    const sample = "cc4d9905-a79e-4d73-b21a-148cabadc1aa";
    const response = await fetch("https://auth.visacli.sh/v1/tap/registry/keys/" + sample, {
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    assert.equal(response.status, 200);
    const doc = await response.json();
    await observe(sample, doc, 84532);
    const r = await (await connect(b.c)).record(keyId(1, sample));
    const key = doc.keys.find((k) => k.id === sample);
    const x = createPublicKeyFromListing(key);
    assert.equal(r.observation.publicKey, "0x" + Buffer.from(x, "base64url").toString("hex"));
    assert.equal(r.current, true);
    console.log("Live Visa listing matched local destination bytes:", sample);
  }
  if (!process.argv.includes("--check")) {
    const config = resolve(tmp, "deployments.json");
    await writeFile(
      config,
      JSON.stringify({ source: g.c, base: b.c, faucet: f, directoryFaucet: directoryPool }),
    );
    const preview = spawn(process.execPath, ["scripts/explorer.mjs", "--serve"], {
      stdio: "inherit",
      env: { ...process.env, REGISTRY_DEPLOYMENTS: config, REGISTRY_EXPLORER_OUT: resolve(tmp, "explorer") },
    });
    children.push(preview);
    await once(preview, "exit");
  }
} finally {
  stop();
}

function createPublicKeyFromListing(key) {
  return createPublicKey(Buffer.from(key.publicKey, "base64")).export({ format: "jwk" }).x;
}
