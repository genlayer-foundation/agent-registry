import { createClient } from "genlayer-js";
import { testnetBradbury } from "genlayer-js/chains";
import { createPublicClient, http, keccak256, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { clientFor, keyId, registryAbi } from "../explorer/registry.js";
import { observe, finalizedLookup } from "../examples/observe.mjs";
import { LookupError, profiles } from "./preflight.mjs";

export async function connectSponsor(config, secret, relayBudget = 0n) {
  const source = clientFor(config.source);
  const base = createPublicClient({ transport: http(config.base.rpc, { timeout: 3500, retryCount: 0 }) });
  const account = privateKeyToAccount(secret);
  const chain = testnetBradbury;
  if ((await source.getChainId()) !== 4221 || config.source.chainId !== 4221 || config.base.chainId !== 84532)
    throw Error("The sponsor requires GenLayer Testnet and Base Sepolia.");
  const gl = createClient({ chain, endpoint: config.source.rpc });
  const consensus = chain.consensusMainContract;
  async function record(client, address, id) {
    const blockNumber = await client.getBlockNumber();
    const read = (functionName) =>
      client.readContract({ address, abi: registryAbi, functionName, args: [id], blockNumber });
    const [r, current] = await Promise.all([read("get"), read("isCurrent")]);
    return { current, revision: r.revision.toString(), observedAt: Number(r.observation.observedAt) };
  }
  async function mirror(id) {
    try {
      if ((await base.getChainId()) !== 84532) throw Error("Wrong mirror network");
      return await record(base, config.base.registry, id);
    } catch {
      // Sponsorship and the canonical registry remain usable during a Base RPC outage.
      return { current: null, revision: null, observedAt: null };
    }
  }
  return {
    identity: [account.address, config.source.registry, config.base.registry].join("/"),
    async records(profile, kid) {
      const id = keyId(profiles.get(profile), kid);
      const [s, b] = await Promise.all([record(source, config.source.registry, id), mirror(id)]);
      return { source: s, base: b };
    },
    async submit(profile, kid, journal) {
      const verifier = profile === "sandbox" ? config.sandboxVerifier : config.verifier;
      if (
        !verifier ||
        !(await source.readContract({
          address: config.source.registry,
          abi: registryAbi,
          functionName: "allowedVerifier",
          args: [verifier],
        }))
      )
        throw new LookupError(503, "This verifier is unavailable on the GenLayer registry.");
      // Persist the signed bytes and worst-case spend before the SDK gets permission to broadcast.
      const signer = {
        ...account,
        async signTransaction(tx) {
          if (tx.chainId !== 4221 || tx.to.toLowerCase() !== consensus.address.toLowerCase())
            throw Error("Unexpected sponsor transaction target.");
          const cost = tx.value + tx.gas * tx.gasPrice;
          if ((await source.getBalance({ address: account.address, blockTag: "pending" })) < cost)
            throw new LookupError(503, "The sponsor wallet needs more test GEN.");
          // The SDK can fall back to a gas limit when estimation fails. Only fund an envelope that simulates.
          await source.call({
            account: account.address,
            to: tx.to,
            data: tx.data,
            value: tx.value,
            gas: tx.gas,
            gasPrice: tx.gasPrice,
            blockTag: "pending",
          });
          const raw = await account.signTransaction(tx);
          await journal(raw, keccak256(raw), cost);
          return raw;
        },
      };
      const wallet = createClient({ chain, account: signer, endpoint: config.source.rpc });
      return observe(wallet, source, config, profiles.get(profile), kid, relayBudget);
    },
    async broadcast(row) {
      let receipt;
      try {
        receipt = await source.getTransactionReceipt({ hash: row.envelope });
      } catch (error) {
        if (error.name !== "TransactionReceiptNotFoundError") throw error;
        try {
          await source.sendRawTransaction({ serializedTransaction: row.raw });
        } catch (err) {
          if (!/already known|known transaction|nonce too low/i.test(err.details || err.message)) throw err;
        }
        return null;
      }
      const event = parseEventLogs({
        abi: consensus.abi,
        eventName: "NewTransaction",
        logs: receipt.logs.filter((log) => log.address.toLowerCase() === consensus.address.toLowerCase()),
      })[0];
      return { hash: receipt.status === "success" ? event?.args.txId || null : null };
    },
    async outcome(hash, profile, kid, sourceRecord) {
      const tx = await gl.getTransaction({ hash });
      const consensus = tx.statusName;
      if (consensus === "CANCELED") return { consensus, outcome: "failed" };
      if (consensus !== "FINALIZED") return { consensus };
      if (tx.txExecutionResultName !== "FINISHED_WITH_RETURN" && Number(tx.txExecutionResult) !== 1)
        return { consensus, outcome: "failed" };
      let observation;
      try {
        ({ observation } = finalizedLookup(tx, config, profiles.get(profile), kid));
      } catch {
        return { consensus, outcome: "failed" };
      }
      if (sourceRecord.observedAt < Number(observation.observedAt))
        return { consensus, outcome: "publishing" };
      return { consensus, outcome: observation.keyType ? "published" : "unlisted" };
    },
  };
}
