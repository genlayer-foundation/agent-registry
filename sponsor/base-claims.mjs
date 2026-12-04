import {
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseAbi,
  parseEther,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { estimateL1Fee } from "viem/op-stack";
import { claimRequest, claimArgs } from "../examples/faucet/proof.mjs";
import { LookupError, profiles } from "./preflight.mjs";

const abi = parseAbi([
  "struct Proof { uint64 created; uint64 expires; bytes32 nonce; bool capitalizedAlgorithm; bytes32 r; bytes32 s; }",
  "function claim(uint8,string,address,Proof)",
  "function claim(string,address,Proof)",
  "function claimWithIssuer(address,string,address,Proof)",
]);
const cap = parseEther("0.00005");

export function claimCall(config, body) {
  try {
    const { profile, recipient, attestation, issuer } = body;
    if (!profiles.has(profile) && profile !== "issuer") throw Error();
    const allowed = ["profile", "recipient", "attestation"];
    if (profile === "issuer") allowed.push("issuer");
    if (Object.keys(body).length !== allowed.length || !allowed.every((k) => Object.hasOwn(body, k)))
      throw Error();
    const directory = profile === "tap" || profile === "sandbox";
    const to = getAddress(directory ? config.directoryFaucet : config.faucet);
    const request = claimRequest(
      "https://genlayer-foundation.github.io/faucets/84532/" + to.toLowerCase() + "/claims",
      recipient,
    );
    const params = claimArgs(request, recipient, attestation);
    const data = encodeFunctionData({
      abi,
      functionName: issuer === undefined ? "claim" : "claimWithIssuer",
      args: directory
        ? [profiles.get(profile), ...params]
        : issuer === undefined
          ? params
          : [getAddress(issuer), ...params],
    });
    return { to, data, proof: params[2] };
  } catch {
    throw new LookupError(
      400,
      "Supply the profile, recipient and matching signed faucet request. Issuer claims also require an issuer address.",
    );
  }
}

export function baseChain(config, secret, maxFee = cap) {
  if (config.base.chainId !== baseSepolia.id) throw Error("Unexpected Base network.");
  const client = createPublicClient({
    chain: baseSepolia,
    transport: http(config.base.rpc, { retryCount: 0, timeout: 6000 }),
  });
  const account = privateKeyToAccount(secret);
  return {
    identity: "base-claims/" + baseSepolia.id + "/" + account.address.toLowerCase(),
    async prepare({ to, data }) {
      if ((await client.getChainId()) !== baseSepolia.id) throw Error("Wrong Base RPC.");
      const call = { account: account.address, to, data, value: 0n };
      let estimate;
      try {
        estimate = await client.estimateGas(call);
      } catch (error) {
        if (/revert/i.test(error.shortMessage || error.details || error.message))
          throw new LookupError(
            422,
            "The faucet rejected this claim. Check the listing, prior payout, recipient and signature.",
          );
        throw error;
      }
      const [fees, l1, nonce, balance] = await Promise.all([
        client.estimateFeesPerGas(),
        estimateL1Fee(client, call),
        client.getTransactionCount({ address: account.address, blockTag: "pending" }),
        client.getBalance({ address: account.address, blockTag: "pending" }),
      ]);
      const gas = (estimate * 12n) / 10n;
      const cost = gas * fees.maxFeePerGas + 2n * l1;
      if (gas > 6000000n || cost > maxFee || cost > balance)
        throw new LookupError(503, "Base claim sponsorship is temporarily outside its gas budget.");
      return account.signTransaction({
        type: "eip1559",
        chainId: baseSepolia.id,
        to,
        data,
        value: 0n,
        gas,
        nonce,
        ...fees,
      });
    },
    async receipt(hash) {
      try {
        return await client.getTransactionReceipt({ hash });
      } catch (error) {
        if (error.name !== "TransactionReceiptNotFoundError") throw error;
      }
    },
    async broadcast(raw) {
      try {
        return await client.sendRawTransaction({ serializedTransaction: raw });
      } catch (error) {
        if (!/already known|nonce too low/i.test(error.details || error.message)) throw error;
      }
    },
  };
}

export function baseClaims(config, chain, ledger, now = Date.now) {
  // Keep the nonce reserved until inclusion. An ambiguous broadcast is retried using the same signed bytes.
  async function deliver(row) {
    const receipt = await chain.receipt(row.envelope);
    if (receipt) {
      const state = receipt.status === "success" ? "confirmed" : "reverted";
      await ledger.update(row, state, row.envelope);
      return { state, transaction: row.envelope };
    }
    await chain.broadcast(row.raw);
    return { state: "pending", transaction: row.envelope };
  }
  return {
    async recover() {
      const row = await ledger.signed();
      if (row) await deliver(row);
    },
    async request(body) {
      const call = claimCall(config, body);
      const id = keccak256(call.data);
      const previous = await ledger.latest(body.profile, id);
      if (previous)
        return previous.state === "signed"
          ? deliver(previous)
          : { state: previous.state, transaction: previous.envelope };
      const fresh = () => {
        const time = BigInt(Math.floor(now() / 1000));
        if (
          call.proof.created > time + 30n ||
          call.proof.expires < time + 8n ||
          call.proof.expires <= call.proof.created ||
          call.proof.expires - call.proof.created > 60n
        )
          throw new LookupError(422, "Sign the claim again immediately before submitting.");
      };
      fresh();
      const active = await ledger.signed();
      if (active && (await deliver(active)).state === "pending")
        throw new LookupError(429, "Another claim is confirming. Retry with a fresh signature.", 5);
      const day = Math.floor(now() / 86400000) * 86400000;
      if ((await ledger.count(day)) >= 10)
        throw new LookupError(429, "The Base sponsor has reached its daily claim limit.");
      const raw = await chain.prepare(call);
      fresh();
      const row = {
        profile: body.profile,
        kid: id,
        state: "signed",
        raw,
        envelope: keccak256(raw),
        created: now(),
      };
      await ledger.reserve(row, day, 10);
      await chain.broadcast(raw);
      return { state: "pending", transaction: row.envelope };
    },
  };
}
