import { readFile, writeFile, rename } from "node:fs/promises";
import { closeSync, openSync, unlinkSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createAccount,
  createClient,
  deriveExternalMessageCallKey,
  encodeExternalMessageFeeParams,
} from "genlayer-js";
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
  toFunctionSelector,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { clientFor, connect, keyId } from "../explorer/registry.js";
import { createPublicKey } from "node:crypto";

const [mode = "check", arg] = process.argv.slice(2);
if (!["check", "deploy", "verify"].includes(mode))
  throw Error("Use check [address], deploy, or verify <Visa CLI UUID>.");
const configPath = new URL("../deployments/testnet.json", import.meta.url);
const progressPath = new URL("../deployments/.testnet-progress.json", import.meta.url);
if (mode !== "check") {
  const lock = new URL(progressPath.href + ".lock");
  try {
    closeSync(openSync(lock, "wx"));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw Error(
      "A testnet run holds the deployment lock. After an interrupted run, confirm it exited before removing deployments/.testnet-progress.json.lock.",
    );
  }
  process.on("exit", () => unlinkSync(lock));
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => process.exit(1));
}
const config = JSON.parse(await readFile(configPath));
const progress = await readFile(progressPath, "utf8")
  .then(JSON.parse)
  .catch((e) => {
    if (e.code === "ENOENT") return {};
    throw e;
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
  const r = await gl.waitForTransactionReceipt({
    hash,
    waitUntil,
    fullTransaction: true,
    interval: 10000,
    retries: 720,
  });
  if (r.txExecutionResultName !== "FINISHED_WITH_RETURN" && Number(r.txExecutionResult) !== 1)
    throw Error("GenVM execution did not return successfully: " + hash);
  return r;
}
async function artifact(file, name) {
  return JSON.parse(await readFile(new URL("../out/" + file + ".sol/" + name + ".json", import.meta.url)));
}
async function deploy(name, field, contract, args, value = 0n) {
  const holder = field === "registry" ? config[name] : config;
  if (holder[field]) {
    if (!(await client[name].getCode({ address: holder[field] })))
      throw Error("Missing bytecode at " + holder[field]);
    return;
  }
  const a = await artifact(contract === "VisaAgentFaucet" ? contract : "AgentRegistry", contract);
  const hash = await once(contract, () =>
    wallet[name].deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, value }),
  );
  holder[field] = (await receipt(name, hash)).contractAddress;
  await save(configPath, config);
}
const sourceAbi = (await artifact("AgentRegistry", "GenLayerAgentRegistry")).abi;
if (mode === "deploy") {
  await deploy("source", "registry", "GenLayerAgentRegistry", [
    account.address,
    86400n,
    config.source.mailbox,
  ]);
  if (!config.verifier) {
    const code = await readFile(new URL("../verifier/visa_verifier.py", import.meta.url), "utf8");
    const hash = await once("VisaVerifier", async () => {
      const { distribution, feeValue } = await gl.estimateTransactionFees({});
      return gl.deployContract({ code, args: [config.source.registry], fees: { distribution, feeValue } });
    });
    const r = await genReceipt(hash, "finalized");
    const ghost = r.txDataDecoded?.contractAddress ?? r.data?.contract_address;
    if (!isAddress(ghost)) throw Error("Missing deployed verifier address: " + hash);
    config.verifier = ghost;
    await save(configPath, config);
  }
  await deploy("base", "registry", "RemoteAgentRegistryWithISM", [
    account.address,
    86400n,
    config.base.mailbox,
    4221,
    config.source.registry,
    config.base.ism,
  ]);
  for (const name of ["source", "base"]) {
    const options = { address: config[name].registry, abi: sourceAbi };
    if (
      !(await client[name].readContract({
        ...options,
        functionName: "allowedVerifier",
        args: [config.verifier],
      }))
    ) {
      await receipt(
        name,
        await wallet[name].writeContract({
          ...options,
          functionName: "setVerifier",
          args: [config.verifier, true],
        }),
      );
    }
  }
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
  // 10 claims of 0.00001 Base Sepolia ETH each.
  await deploy(
    "base",
    "faucet",
    "VisaAgentFaucet",
    [config.base.registry, process.env.FAUCET_ISSUER_ADDRESS || account.address, parseEther("0.00001")],
    parseEther("0.0001"),
  );
  console.log("Deployment addresses saved to deployments/testnet.json");
} else {
  if (!config.verifier || !config.base.registry) throw Error("Run deploy first");
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(arg || ""))
    throw Error("Supply a lowercase production Visa CLI key UUID");
  const url = "https://auth.visacli.sh/v1/tap/registry/keys/" + arg;
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw Error("Visa lookup returned HTTP " + response.status);
  const listing = await response.json();
  const key = listing.keys?.find((k) => k.id === arg);
  if (
    !listing.isActive ||
    listing.simulated ||
    key?.status !== "active" ||
    key.directory?.directoryOrigin !== "https://agenticdirectory.visa.com"
  )
    throw Error("Expected an active production listing");
  const jwk = createPublicKey(Buffer.from(key.publicKey, "base64")).export({ format: "jwk" });
  const expectedKey = "0x" + Buffer.from(jwk.x, "base64url").toString("hex");
  const label = "verify:" + arg;
  if (!progress[label + ":start"]) {
    progress[label + ":start"] = (await client.source.getBlockNumber()).toString();
    await save(progressPath, progress);
  }
  const hash = await once(label, async () => {
    const gasLimit = 2000000n,
      maxGasPrice = 4n * (await client.source.getGasPrice());
    const messageAllocations = [
      {
        messageType: 0,
        onAcceptance: false,
        recipient: config.source.registry,
        callKey: deriveExternalMessageCallKey(toFunctionSelector("publish(bytes,uint32,address)")),
        budget: gasLimit * maxGasPrice,
        feeParams: encodeExternalMessageFeeParams({ gasLimit, maxGasPrice }),
      },
    ];
    const { distribution, feeValue } = await gl.estimateTransactionFees({ messageAllocations });
    return gl.writeContract({
      address: config.verifier,
      functionName: "verify",
      args: [1, arg, 84532],
      value: BigInt(process.env.RELAY_BUDGET_WEI || 0),
      fees: { distribution, feeValue, messageAllocations },
    });
  });
  const tx = await genReceipt(hash, "finalized");
  const id = keyId(1, arg);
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
          r.verifier.toLowerCase() === config.verifier.toLowerCase() &&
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
    remote.observation.agentId !== listing.id ||
    remote.observation.directory !== 1 ||
    remote.verifier.toLowerCase() !== config.verifier.toLowerCase()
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
