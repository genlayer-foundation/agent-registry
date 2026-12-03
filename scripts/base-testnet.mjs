import { readFile, writeFile, rename } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { closeSync, openSync, unlinkSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { createAccount, createClient } from "genlayer-js";
import { testnetBradbury } from "genlayer-js/chains";
import {
  createWalletClient,
  defineChain,
  formatEther,
  getAddress,
  http,
  isAddress,
  pad,
  parseAbi,
  parseEther,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { clientFor, connect, keyId } from "../explorer/registry.js";
import { lookupReceipt, observe } from "../examples/observe.mjs";
import { createPublicKey } from "node:crypto";

const [mode = "check", arg] = process.argv.slice(2);
if (!["check", "deploy", "pools", "verify"].includes(mode))
  throw Error("Use check [address], deploy, pools, or verify <Visa CLI UUID>.");
const configPath = process.env.REGISTRY_DEPLOYMENTS
  ? pathToFileURL(resolve(process.env.REGISTRY_DEPLOYMENTS))
  : new URL("../deployments/testnet.json", import.meta.url);
const originalProgressPath = process.env.REGISTRY_DEPLOYMENTS
  ? new URL(configPath.href + ".progress")
  : new URL("../deployments/.testnet-progress.json", import.meta.url);
const progressPath = ["pools", "deploy"].includes(mode)
  ? new URL(originalProgressPath.href + "." + mode)
  : originalProgressPath;
if (mode !== "check") {
  const lock = new URL(
    (mode === "pools" ? originalProgressPath.href + ".deploy" : progressPath.href) + ".lock",
  );
  try {
    closeSync(openSync(lock, "wx"));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw Error("A testnet run holds " + lock.pathname + ". Confirm it exited before removing a stale lock.");
  }
  process.on("exit", () => unlinkSync(lock));
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => process.exit(1));
}
const config = JSON.parse(await readFile(configPath));
const progress = await readFile(progressPath, "utf8")
  .then(JSON.parse)
  .catch(async (e) => {
    if (e.code !== "ENOENT") throw e;
    if (mode !== "deploy") return {};
    // Older checkouts shared a ledger. Preserve any submitted deployments on upgrade.
    const old = await readFile(originalProgressPath, "utf8").catch((err) => {
      if (err.code === "ENOENT") return "{}";
      throw err;
    });
    return Object.fromEntries(Object.entries(JSON.parse(old)).filter(([key]) => !key.startsWith("verify:")));
  });
async function save(path, data) {
  const temp = new URL(path.href + "." + process.pid + ".tmp");
  await writeFile(temp, JSON.stringify(data, null, 2) + "\n");
  await rename(temp, path);
}
const account = process.env.REGISTRY_DEPLOYER_KEY
  ? privateKeyToAccount(process.env.REGISTRY_DEPLOYER_KEY)
  : null;
const mailboxAbi = parseAbi([
  "function localDomain() view returns (uint32)",
  "function delivered(bytes32) view returns (bool)",
  "event ProcessId(bytes32 indexed messageId)",
]);
const client = { source: clientFor(config.source), base: clientFor(config.base) };
const wallet = {};
for (const [name, id] of [
  ["source", 4221],
  ["base", 84532],
]) {
  const chain = config[name];
  if (chain.chainId !== id || (await client[name].getChainId()) !== id)
    throw Error("RPC chain mismatch: " + name);
  const domain = await client[name].readContract({
    address: chain.mailbox,
    abi: mailboxAbi,
    functionName: "localDomain",
  });
  if (domain !== id) throw Error("Mailbox domain mismatch: " + name);
  const address = mode === "check" ? arg || account?.address : account?.address;
  const balance = address ? await client[name].getBalance({ address: getAddress(address) }) : null;
  console.log(
    chain.name,
    "domain",
    domain,
    "at block",
    String(await client[name].getBlockNumber()),
    ...(balance === null ? [] : ["balance", formatEther(balance)]),
  );
  if (mode !== "check" && (!account || balance === 0n))
    throw Error("The project signer needs test funds on " + chain.name);
  if (account) {
    const network = defineChain({
      id,
      name: chain.name,
      nativeCurrency: {
        name: name === "base" ? "Ether" : "GEN",
        symbol: name === "base" ? "ETH" : "GEN",
        decimals: 18,
      },
      rpcUrls: { default: { http: [chain.rpc] } },
    });
    wallet[name] = createWalletClient({ chain: network, account, transport: http(chain.rpc) });
  }
}
if (!(await client.base.getCode({ address: config.base.ism })))
  throw Error("Base route security module missing");
if (mode === "check") process.exit(0);
const gl = createClient({
  chain: testnetBradbury,
  account: createAccount(process.env.REGISTRY_DEPLOYER_KEY),
});
if ((await gl.getChainId()) !== 4221) throw Error("Bradbury network mismatch");

async function once(label, send) {
  if (!progress[label]) {
    const hash = await send();
    console.log(label, hash);
    progress[label] = hash;
    await save(progressPath, progress);
  }
  return progress[label];
}
async function receipt(name, hash) {
  const r = await client[name].waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw Error("EVM transaction reverted: " + hash);
  return r;
}
async function genReceipt(hash, waitUntil) {
  const r = await lookupReceipt(gl, hash, waitUntil);
  if (r.txExecutionResultName !== "FINISHED_WITH_RETURN" && Number(r.txExecutionResult) !== 1)
    throw Error("GenVM execution did not return successfully: " + hash);
  return r;
}
async function artifact(file, name) {
  return JSON.parse(await readFile(new URL("../out/" + file + ".sol/" + name + ".json", import.meta.url)));
}
async function deploy(name, field, contract, args, value = 0n) {
  const chainFaucet = name === "source" && (field === "faucet" || field === "directoryFaucet");
  const holder = chainFaucet || field === "registry" || field === "identityLinks" ? config[name] : config;
  if (holder[field]) {
    if (!(await client[name].getCode({ address: holder[field] })))
      throw Error("Missing bytecode at " + holder[field]);
    return;
  }
  const a = await artifact(contract.startsWith("Visa") ? contract : "AgentRegistry", contract);
  const hash = await once(field === "identityLinks" || chainFaucet ? name + ":" + contract : contract, () =>
    wallet[name].deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, value }),
  );
  holder[field] = (await receipt(name, hash)).contractAddress;
  await save(configPath, config);
}
const sourceAbi = (await artifact("AgentRegistry", "GenLayerAgentRegistry")).abi;
async function submitVerifier(field, label, args) {
  if (config[field]) return;
  const code = await readFile(new URL("../verifier/visa_verifier.py", import.meta.url), "utf8");
  const hash = await once(label, async () => {
    const { distribution, feeValue } = await gl.estimateTransactionFees({});
    return gl.deployContract({ code, args, fees: { distribution, feeValue } });
  });
  // Wait for inclusion before sending the next constructor from this account.
  const decision = await genReceipt(hash, "decided");
  const pending = decision.txDataDecoded?.contractAddress ?? decision.data?.contract_address;
  if (!isAddress(pending)) throw Error("Missing verifier address at decision: " + hash);
  console.log(field, "awaiting finalization", pending);
  return hash;
}
async function finalizeVerifier(field, hash) {
  if (!hash) return;
  const result = await genReceipt(hash, "finalized");
  const ghost = result.txDataDecoded?.contractAddress ?? result.data?.contract_address;
  if (!isAddress(ghost)) throw Error("Missing deployed verifier address: " + hash);
  config[field] = ghost;
  await save(configPath, config);
}

async function setVerifier(name, address, verifier, allowed) {
  const options = { address, abi: sourceAbi };
  const enabled = await client[name].readContract({
    ...options, functionName: "allowedVerifier", args: [verifier],
  });
  if (enabled === allowed) return;
  const hash = await wallet[name].writeContract({
    ...options, functionName: "setVerifier", args: [verifier, allowed],
  });
  await receipt(name, hash);
  console.log(name, address, allowed ? "enabled" : "retired", verifier, hash);
}

function previousPool(name, tier) {
  if (config.previousFaucets?.[name]) return config.previousFaucets[name][tier] || zeroAddress;
  const previous = config.previous?.[name];
  if ((previous?.payoutToken || zeroAddress).toLowerCase() !== (config[name].payoutToken || zeroAddress).toLowerCase())
    return zeroAddress;
  return previous?.[tier] || zeroAddress;
}

const poolAbi = parseAbi([
  "function drip() view returns (uint256)",
  "function registry() view returns (address)",
  "function payoutToken() view returns (address)",
  "function previousPool() view returns (address)",
  "function issuerClaims() view returns (address)",
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
]);

async function poolDeployment(name, contract, args, value = 0n) {
  const a = await artifact(contract, contract);
  const label = [name, contract, ...args.map(String)].join(":");
  const tx = await once(label, () =>
    wallet[name].deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, value }),
  );
  return getAddress((await receipt(name, tx)).contractAddress);
}

async function deployFaucets() {
  const token = config.base.payoutToken;
  if (getAddress(token) !== getAddress("0x11D020691eA5E7c3e3C681d14Eb4e82Acd04F571"))
    throw Error("Unexpected Base Sepolia GEN token.");
  // Keep the published addresses intact until both networks have funded and verified pools.
  const next = structuredClone(config);
  for (const name of ["source", "base"]) {
    const chain = config[name];
    const pools = name === "source" ? config.source : config;
    const nextPools = name === "source" ? next.source : next;
    const asset = chain.payoutToken || zeroAddress;
    const currentDeployment = Boolean(chain.issuerClaims);
    if (!currentDeployment && (pools.faucet || pools.directoryFaucet) && mode !== "pools")
      throw Error("Run pools to migrate the existing funded faucets.");
    const issuerClaims =
      chain.issuerClaims || (await poolDeployment(name, "VisaIssuerClaims", [chain.registry]));
    next[name].issuerClaims = issuerClaims;
    const read = (address, functionName, args = []) =>
      client[name].readContract({ address, abi: poolAbi, functionName, args });
    if (getAddress(await read(issuerClaims, "registry")) !== getAddress(chain.registry))
      throw Error("Wrong issuer registry");
    const previous = {};
    for (const [field, contract, drip] of [
      ["faucet", "VisaCardFaucet", parseEther("10")],
      ["directoryFaucet", "VisaDirectoryFaucet", parseEther("1")],
    ]) {
      const prior = (!currentDeployment && pools[field]) || previousPool(name, field);
      previous[field] = prior;
      const args = [chain.registry, drip, prior, asset];
      if (field === "faucet") args.push(issuerClaims);
      const pool = currentDeployment
        ? pools[field]
        : await poolDeployment(name, contract, args, name === "source" ? 10n * drip : 0n);
      const [amount, registry, tokenAddress, predecessor] = await Promise.all(
        ["drip", "registry", "payoutToken", "previousPool"].map((method) => read(pool, method)),
      );
      if (
        drip !== amount ||
        getAddress(chain.registry) !== registry ||
        getAddress(asset) !== tokenAddress ||
        getAddress(prior) !== predecessor ||
        (field === "faucet" && (await read(pool, "issuerClaims")) !== getAddress(issuerClaims))
      )
        throw Error("Unexpected faucet configuration at " + pool);
      if (name === "base" && !currentDeployment) {
        const hash = await once("fund:" + pool, async () => {
          const { request } = await client.base.simulateContract({
            address: asset,
            abi: poolAbi,
            functionName: "transfer",
            args: [pool, 10n * drip],
            account,
          });
          return wallet.base.writeContract(request);
        });
        const funding = await receipt("base", hash);
        if (
          (await client.base.readContract({
            address: asset,
            abi: poolAbi,
            functionName: "balanceOf",
            args: [pool],
            blockNumber: funding.blockNumber,
          })) <
          10n * drip
        )
          throw Error("Missing GEN funding at " + pool);
      }
      nextPools[field] = pool;
      if (field === "faucet") next[name].cardFaucet = pool;
    }
    (next.previousFaucets ??= {})[name] = previous;
  }
  Object.assign(config, next);
  await save(configPath, config);
}

async function switchVerifiers() {
  for (const name of ["source", "base"]) {
    const address = config[name].registry;
    if (config.previous) {
      const old = config.previous[name].registry;
      if (getAddress(old) === getAddress(address)) throw Error("Previous and replacement registries coincide.");
      const abi = parseAbi([
        "function previousPool() view returns (address)",
        "function registry() view returns (address)",
      ]);
      for (const tier of ["faucet", "directoryFaucet"]) {
        const pool = (name === "source" ? config.source : config)[tier];
        const read = (functionName) => client[name].readContract({ address: pool, abi, functionName });
        const [previous, registry] = await Promise.all([read("previousPool"), read("registry")]);
        if (previous !== getAddress(previousPool(name, tier)) || registry !== getAddress(address))
          throw Error("Replacement pool points to the wrong registry or claim history.");
      }
      for (const field of ["verifier", "sandboxVerifier"])
        await setVerifier(name, old, config.previous[field], false);
    }
    for (const field of ["verifier", "sandboxVerifier"])
      await setVerifier(name, address, config[field], true);
  }
}

if (mode === "pools") {
  await deployFaucets();
} else if (mode === "deploy") {
  await deploy("source", "registry", "GenLayerAgentRegistry", [account.address, 0n, config.source.mailbox]);
  const production = await submitVerifier("verifier", "VisaVerifier", [config.source.registry]);
  const sandbox = await submitVerifier("sandboxVerifier", "VisaSandboxVerifier", [
    config.source.registry,
    true,
  ]);
  await deploy("base", "registry", "RemoteAgentRegistryWithISM", [
    account.address,
    0n,
    config.base.mailbox,
    4221,
    config.source.registry,
    config.base.ism,
  ]);
  const options = { address: config.source.registry, abi: sourceAbi };
  if (
    (
      await client.source.readContract({ ...options, functionName: "mirror", args: [84532] })
    ).toLowerCase() !== pad(config.base.registry).toLowerCase()
  ) {
    await receipt(
      "source",
      await wallet.source.writeContract({
        ...options,
        functionName: "setMirror",
        args: [84532, config.base.registry],
      }),
    );
  }
  for (const name of ["base", "source"]) {
    const chain = config[name];
    if (chain.identityRegistry) {
      await deploy(name, "identityLinks", "VisaIdentityLinks", [chain.registry, chain.identityRegistry]);
    }
  }
  await deployFaucets();
  await finalizeVerifier("verifier", production);
  await finalizeVerifier("sandboxVerifier", sandbox);
  await switchVerifiers();
  console.log("Deployment addresses saved to", configPath.pathname);
} else {
  if (!config.verifier || !config.base.registry) throw Error("Run deploy first");
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(arg || ""))
    throw Error("Supply a lowercase Visa directory key UUID");
  const requested = process.argv[4] || "cli";
  const profiles = { cli: [1], tap: [2], sandbox: [3], both: [1, 2] }[requested];
  if (!profiles) throw Error("Choose cli, tap, sandbox or both.");
  if (requested === "sandbox" && !config.sandboxVerifier) {
    // Queue the test observation behind our accepted deployment. The deploy process
    // authorizes its ghost on both chains only after the constructor is finalized.
    const deployment = JSON.parse(await readFile(new URL(originalProgressPath.href + ".deploy")));
    if (!deployment.VisaSandboxVerifier) throw Error("Deploy the sandbox verifier first.");
    const accepted = await genReceipt(deployment.VisaSandboxVerifier, "decided");
    const ghost = accepted.txDataDecoded?.contractAddress ?? accepted.data?.contract_address;
    if (!isAddress(ghost)) throw Error("Missing sandbox verifier address.");
    config.sandboxVerifier = ghost;
  }
  const jobs = [];
  for (const profile of profiles) jobs.push(await submitObservation(profile));
  for (const job of jobs) await confirmDelivery(job);
}

async function submitObservation(profile) {
  const url =
    (profile === 1
      ? "https://auth.visacli.sh/v1/tap/registry/keys/"
      : (profile === 3 ? "https://sbx.agenticdirectory.visa.com" : "https://agenticdirectory.visa.com") +
        "/.well-known/jwks/keys/") + arg;
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw Error("Visa lookup returned HTTP " + response.status);
  const listing = await response.json();
  const key = profile === 1 ? listing.keys?.find((k) => k.id === arg) : listing.key;
  if (
    key?.id !== arg ||
    key.status !== "active" ||
    (profile === 1
      ? !listing.isActive ||
        listing.simulated ||
        key.directory?.directoryOrigin !== "https://agenticdirectory.visa.com"
      : !["known", "trusted"].includes(listing.agent?.agentType))
  )
    throw Error("Expected an active listing from the selected Visa source");
  const jwk =
    profile === 1
      ? createPublicKey(Buffer.from(key.publicKey, "base64")).export({ format: "jwk" })
      : key.publicKeyJwk;
  const expectedKey =
    "0x" +
    Buffer.concat([jwk.x, ...(jwk.y ? [jwk.y] : [])].map((part) => Buffer.from(part, "base64url"))).toString(
      "hex",
    );
  const label = "verify:" + (profile === 1 ? "" : profile === 2 ? "tap:" : "sandbox:") + arg;
  if (!progress[label + ":start"]) {
    progress[label + ":start"] = (await client.source.getBlockNumber()).toString();
    await save(progressPath, progress);
  }
  const hash = await once(label, async () => {
    return observe(gl, client.source, config, profile, arg, BigInt(process.env.RELAY_BUDGET_WEI || "0"));
  });
  return { profile, label, expectedKey, listing, hash };
}

async function confirmDelivery({ profile, label, expectedKey, listing, hash }) {
  const tx = await genReceipt(hash, "finalized");
  const id = keyId(profile, arg);
  let cursor = BigInt(progress[label + ":start"]),
    dispatch;
  // Search after submission and correlate the specific request's observation timestamp on chain.
  for (let attempt = 0; attempt < 120 && !dispatch; attempt++) {
    const head = await client.source.getBlockNumber();
    while (cursor <= head && !dispatch) {
      const to = cursor + 199n > head ? head : cursor + 199n;
      const events = await client.source.getContractEvents({
        address: config.source.registry,
        abi: sourceAbi,
        eventName: "Dispatched",
        args: { id, domain: 84532 },
        fromBlock: cursor,
        toBlock: to,
      });
      for (const event of events) {
        const r = await client.source.readContract({
          address: config.source.registry,
          abi: sourceAbi,
          functionName: "get",
          args: [id],
          blockNumber: event.blockNumber,
        });
        if (
          r.revision === event.args.revision &&
          r.observation.observedAt === BigInt(tx.createdTimestamp) &&
          r.verifier.toLowerCase() ===
            (profile === 3 ? config.sandboxVerifier : config.verifier).toLowerCase() &&
          r.observation.publicKey === expectedKey
        ) {
          dispatch = event;
          break;
        }
      }
      cursor = to + 1n;
    }
    if (!dispatch) await sleep(5000);
  }
  if (!dispatch)
    throw Error(
      "No matching finalized dispatch. Inspect Updated/DispatchDeferred and callback gas for " + hash,
    );
  const message = dispatch.args.messageId;
  console.log("GenLayer callback", dispatch.transactionHash, "Hyperlane message", message);
  const delivered = (blockNumber) =>
    client.base.readContract({
      address: config.base.mailbox,
      abi: mailboxAbi,
      functionName: "delivered",
      args: [message],
      blockNumber,
    });
  for (let i = 0; i < 180 && !(await delivered()); i++) await sleep(10000);
  if (!(await delivered())) throw Error("Message delivery pending: " + message);
  const remote = await (await connect(config.base)).record(id);
  if (
    !remote?.current ||
    remote.revision !== dispatch.args.revision ||
    remote.observation.publicKey !== expectedKey ||
    remote.observation.agentId !== (profile === 1 ? listing.id : "") ||
    remote.observation.directory !== (profile === 3 ? 2 : 1) ||
    remote.verifier.toLowerCase() !== (profile === 3 ? config.sandboxVerifier : config.verifier).toLowerCase()
  )
    throw Error("Base observation differs from the verified listing");
  console.log("Delivered to Base Sepolia and matched Visa", {
    verifierTx: hash,
    message,
    revision: String(remote.revision),
    publicKey: expectedKey,
  });
  delete progress[label];
  delete progress[label + ":start"];
  await save(progressPath, progress);
}
