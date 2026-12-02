import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createWalletClient, defineChain, http, pad, parseEther } from "viem";
import { faucetServer } from "../examples/faucet/server.mjs";
import { claimPath, digest } from "../examples/faucet/proof.mjs";
import { clientFor, connect, keyId } from "../explorer/registry.js";

const children = [],
  cleanup = [];
function stop() {
  for (const close of cleanup) close();
  for (const p of children) p.kill();
}
process.on("exit", stop);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));
const tmp = await mkdtemp(resolve(tmpdir(), "visa-agent-demo-"));
const artifact = async (file, name) => JSON.parse(await readFile("out/" + file + ".sol/" + name + ".json"));
const [mail, source, mirror, faucet] = await Promise.all([
  artifact("AgentRegistry.t", "MailboxFixture"),
  artifact("AgentRegistry", "GenLayerAgentRegistry"),
  artifact("AgentRegistry", "RemoteAgentRegistryWithISM"),
  artifact("VisaAgentFaucet", "VisaAgentFaucet"),
]);
async function network(name, id) {
  const available = createServer();
  available.listen(0, "127.0.0.1");
  await once(available, "listening");
  const port = available.address().port;
  await new Promise((done) => available.close(done));
  const child = spawn(
    "anvil",
    ["--silent", "--host", "127.0.0.1", "--port", String(port), "--chain-id", String(id)],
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
  for (let i = 0; i < 60 && !accounts; i++) {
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
  const send = async (address, a, functionName, args) => {
    const { request } = await reader.simulateContract({
      address,
      abi: a.abi,
      functionName,
      args,
      account: accounts[0],
    });
    return receipt(await writer.writeContract(request));
  };
  return { c, accounts, reader, writer, receipt, deploy, call, send };
}

try {
  const [g, b] = await Promise.all([
    network("GenLayer · local demo", 4221),
    network("Base Sepolia · local demo", 84532),
  ]);
  const ghost = g.accounts[1];
  const outbound = await g.deploy(mail, []),
    inbound = await b.deploy(mail, []);
  g.c.registry = await g.deploy(source, [g.accounts[0], 86400n, outbound]);
  // The local mailbox also provides a contract address for the fixture ISM getter.
  b.c.registry = await b.deploy(mirror, [b.accounts[0], 86400n, inbound, 4221, g.c.registry, inbound]);
  await g.send(g.c.registry, source, "setVerifier", [ghost, true]);
  await b.send(b.c.registry, mirror, "setVerifier", [ghost, true]);
  await g.send(g.c.registry, source, "setMirror", [84532, b.c.registry]);
  const drip = parseEther("0.00001");
  const f = await b.deploy(faucet, [b.c.registry, b.accounts[0], drip], 10n * drip);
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
  async function observe(id, doc, destination) {
    const output = resolve(tmp, "callback");
    const timestamp = (await g.reader.getBlock()).timestamp;
    const input = {
      registry: g.c.registry,
      datetime: new Date(Number(timestamp) * 1000).toISOString(),
      kid: id,
      listing: doc,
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

  const origin = "https://faucet.example",
    path = claimPath(84532, f);
  const server = faucetServer({
    origin,
    chain: b.c,
    faucet: f,
    issue: async (args) => (await b.send(f, faucet, "claim", args)).transactionHash,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => server.close());
  const endpoint = "http://127.0.0.1:" + server.address().port + path;
  const recipient = b.accounts[5],
    body = JSON.stringify({ recipient });
  const before = await b.reader.getBalance({ address: recipient });
  const headers = {
    accept: "*/*",
    "content-type": "application/json",
    "signature-agent": '"https://agenticdirectory.visa.com"',
    "content-digest": "sha-256=:" + digest(body) + ":",
  };
  const fields = {
    "@method": "POST",
    "@scheme": "https",
    "@authority": "faucet.example",
    "@path": path,
    "@query": "?",
    "content-digest": headers["content-digest"],
    accept: "*/*",
    "content-type": "application/json",
    "signature-agent": headers["signature-agent"],
  };
  const covered = Object.keys(fields)
    .map((k) => '"' + k + '"')
    .join(" ");
  const now = Math.floor(Date.now() / 1000);
  const params =
    "(" +
    covered +
    ");created=" +
    now +
    ";expires=" +
    (now + 60) +
    ';keyid="' +
    kid +
    '";alg="ed25519";nonce="' +
    randomBytes(32).toString("base64") +
    '";tag="agent-browser-auth"';
  const base = [
    ...Object.entries(fields).map(([k, v]) => '"' + k + '": ' + v),
    '"@signature-params": ' + params,
  ].join("\n");
  headers["signature-input"] = "sig2=" + params;
  headers.signature = "sig2=:" + sign(null, Buffer.from(base), privateKey).toString("base64") + ":";
  const post = (body, headers) => fetch(endpoint, { method: "POST", body, headers });
  assert.equal((await post(JSON.stringify({ recipient: b.accounts[6] }), headers)).status, 403);
  const other = generateKeyPairSync("ed25519");
  assert.equal(
    (
      await post(body, {
        ...headers,
        signature: "sig2=:" + sign(null, Buffer.from(base), other.privateKey).toString("base64") + ":",
      })
    ).status,
    403,
  );
  const paid = await post(body, headers);
  const answer = await paid.json();
  assert.equal(paid.status, 200, JSON.stringify(answer));
  assert.equal(
    await b.reader.getBalance({ address: recipient, blockNumber: (await b.reader.getBlock()).number }),
    before + drip,
  );
  assert.equal((await post(body, headers)).status, 409);
  console.log(
    "Signed faucet request paid 0.00001 local ETH once. Replays, changed recipients and wrong keys were rejected.",
    answer.transaction,
  );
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
    await writeFile(config, JSON.stringify({ source: g.c, base: b.c, faucet: f }));
    const preview = spawn(process.execPath, ["scripts/explorer.mjs", "--serve"], {
      stdio: "inherit",
      env: { ...process.env, REGISTRY_DEPLOYMENTS: config },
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
