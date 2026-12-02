import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { claimArgs, claimRequest } from "./proof.mjs";

const [recipient, mode] = process.argv.slice(2);
if (!recipient || (mode !== undefined && mode !== "--send"))
  throw Error("Usage: npm run faucet -- <recipient> [--send]");
const cfg = JSON.parse(await readFile(new URL("../../deployments/testnet.json", import.meta.url)));
if (!cfg.faucet || cfg.base.chainId !== baseSepolia.id) throw Error("Deploy the Base Sepolia faucet first");
const client = createPublicClient({ chain: baseSepolia, transport: http(cfg.base.rpc) });
if ((await client.getChainId()) !== baseSepolia.id) throw Error("Wrong RPC chain");
const abi = parseAbi([
  "function AUTHORITY() view returns (string)",
  "function claimPath() view returns (string)",
  "struct Proof { uint64 created; uint64 expires; bytes32 nonce; bool capitalizedAlgorithm; bytes32 r; bytes32 s; }",
  "function claim(string kid, address recipient, Proof proof)",
]);
const contract = { address: cfg.faucet, abi };
const read = (functionName) => client.readContract({ ...contract, functionName });
const [authority, path] = await Promise.all([read("AUTHORITY"), read("claimPath")]);
if (
  authority !== "genlayer-foundation.github.io" ||
  path !== "/faucets/84532/" + cfg.faucet.toLowerCase() + "/claims"
)
  throw Error("Unexpected faucet signing domain");
if (mode === "--send" && !process.env.FAUCET_RELAYER_KEY)
  throw Error("Set FAUCET_RELAYER_KEY to pay Base Sepolia gas");
const payer = mode === "--send" ? privateKeyToAccount(process.env.FAUCET_RELAYER_KEY) : undefined;
const request = claimRequest("https://" + authority + path, recipient);
const visaEnv = { ...process.env };
delete visaEnv.FAUCET_RELAYER_KEY;
delete visaEnv.REGISTRY_DEPLOYER_KEY;
const attestation = JSON.parse(
  execFileSync("visa-tool", ["attest_http_request", JSON.stringify(request)], {
    encoding: "utf8",
    env: visaEnv,
  }),
);
const args = claimArgs(request, recipient, attestation);
const call = { ...contract, functionName: "claim", args };
await client.simulateContract({ ...call, account: payer?.address });
if (payer) {
  const wallet = createWalletClient({ chain: baseSepolia, account: payer, transport: http(cfg.base.rpc) });
  const hash = await wallet.writeContract(call);
  console.log("Submitted claim", hash);
  if ((await client.waitForTransactionReceipt({ hash })).status !== "success") throw Error("Claim reverted");
} else {
  console.log(
    JSON.stringify({
      chainId: baseSepolia.id,
      to: cfg.faucet,
      data: encodeFunctionData(call),
      expires: Number(args[2].expires),
    }),
  );
}
