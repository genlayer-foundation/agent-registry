import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createWalletClient, http, keccak256, parseAbi, stringToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { clientFor, connect, keyId } from "../../explorer/registry.js";
import { checkSignature, claimPath, readProof } from "./proof.mjs";

const abi = parseAbi([
  "function claim(bytes32,bytes32,bytes32,address,uint64)",
  "function registry() view returns (address)",
  "function issuer() view returns (address)",
]);
export function faucetServer({ origin, chain, faucet, issue }) {
  const url = new URL(claimPath(chain.chainId, faucet), origin);
  if (url.protocol !== "https:" || url.origin !== origin)
    throw Error("Set FAUCET_ORIGIN to an exact HTTPS origin.");
  let issuing = false;
  return createServer(async (req, res) => {
    const reply = (code, data) => {
      res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    };
    if (req.method !== "POST" || req.url !== url.pathname) return reply(404, { error: "Unknown endpoint" });
    try {
      const parts = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 1024) return reply(413, { error: "Claim body exceeds 1 KiB" });
        parts.push(part);
      }
      let proof;
      try {
        proof = readProof(url, req.headers, Buffer.concat(parts), Math.floor(Date.now() / 1000));
      } catch (e) {
        return reply(403, { error: e.message });
      }
      const s = await connect(chain);
      const id = keyId(1, proof.kid);
      const record = await s.record(id);
      try {
        checkSignature(proof, record);
      } catch (e) {
        return reply(403, { error: e.message });
      }
      if (issuing) return reply(503, { error: "Issuer busy. Sign a fresh request and retry." });
      issuing = true;
      try {
        const { publicKey, agentId } = record.observation;
        const hash = await issue([
          id,
          keccak256(publicKey),
          keccak256(stringToHex(agentId)),
          proof.recipient,
          proof.deadline,
        ]);
        return reply(200, { transaction: hash });
      } finally {
        issuing = false;
      }
    } catch (e) {
      // Avoid exposing RPC URLs or wallet configuration in the public response.
      if (e.walk?.((err) => err.name === "ContractFunctionRevertedError"))
        return reply(409, { error: "On-chain faucet claim refused." });
      return reply(503, {
        error: "Unable to complete the claim. Check the faucet transaction and balance before retrying.",
      });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = JSON.parse(await readFile(new URL("../../deployments/testnet.json", import.meta.url)));
  if (!cfg.faucet || !cfg.base.registry) throw Error("Deploy the Base Sepolia mirror and faucet first.");
  const client = clientFor(cfg.base);
  const account = privateKeyToAccount(process.env.FAUCET_ISSUER_KEY);
  if ((await client.getChainId()) !== baseSepolia.id || cfg.base.chainId !== baseSepolia.id)
    throw Error("Wrong network");
  const read = (functionName) => client.readContract({ address: cfg.faucet, abi, functionName });
  const [registry, issuer] = await Promise.all([read("registry"), read("issuer")]);
  if (
    registry.toLowerCase() !== cfg.base.registry.toLowerCase() ||
    issuer.toLowerCase() !== account.address.toLowerCase()
  )
    throw Error("Faucet configuration mismatch");
  const wallet = createWalletClient({ chain: baseSepolia, transport: http(cfg.base.rpc), account });
  const issue = async (args) => {
    const { request } = await client.simulateContract({
      address: cfg.faucet,
      abi,
      functionName: "claim",
      args,
      account,
    });
    const hash = await wallet.writeContract(request);
    if ((await client.waitForTransactionReceipt({ hash })).status !== "success")
      throw Error("Payout reverted");
    return hash;
  };
  faucetServer({ origin: process.env.FAUCET_ORIGIN, chain: cfg.base, faucet: cfg.faucet, issue }).listen(
    Number(process.env.PORT || 4180),
    "127.0.0.1",
    () => console.log("Faucet listening on loopback behind the HTTPS origin."),
  );
}
