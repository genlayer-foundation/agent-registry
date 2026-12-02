import { deriveExternalMessageCallKey, encodeExternalMessageFeeParams } from "genlayer-js";
import { setTimeout as sleep } from "node:timers/promises";
import { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, parseAbi, parseAbiParameters, toFunctionSelector } from "viem";
import { observationStruct } from "../explorer/registry.js";

const publishAbi = parseAbi(["function publish(bytes,uint32,address)"]);
const observationParams = parseAbiParameters([observationStruct, "Observation observation"]);
const pollingInterval = 20_000;

export function temporaryRpcError(error) {
  for (let cause = error; cause; cause = cause.cause) {
    if (/rate limit|\b429\b|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i.test(cause.message))
      return true;
  }
  return false;
}

export async function lookupReceipt(gl, hash, waitUntil = "finalized") {
  const deadline = Date.now() + 2 * 60 * 60 * 1000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await gl.waitForTransactionReceipt({
        hash, waitUntil, fullTransaction: true, interval: pollingInterval,
        retries: Math.max(0, Math.ceil((deadline - Date.now()) / pollingInterval)),
      });
    } catch (error) {
      if (Date.now() >= deadline || !temporaryRpcError(error)) throw error;
      // Only retry polling a known hash. Never resubmit the paid lookup.
      await sleep(Math.min(60000, 3000 * (attempt + 1)));
    }
  }
}

export function finalizedLookup(receipt, config, profile, kid) {
  const callback = receipt.messages?.find((m) =>
    !m.onAcceptance && m.recipient.toLowerCase() === config.source.registry.toLowerCase()
      && m.data.startsWith(toFunctionSelector("publish(bytes,uint32,address)"))
  );
  if (!callback) throw Error("The finalized lookup has no registry callback.");
  const { args: [encoded, destination] } = decodeFunctionData({ abi: publishAbi, data: callback.data });
  const [observation] = decodeAbiParameters(observationParams, encoded);
  if (observation.profile !== profile || observation.kid !== kid || destination !== config.base.chainId)
    throw Error("Unexpected observation or destination in the finalized lookup.");
  return { observation, encoded };
}

export function reflectsLookup(record, lookup) {
  if (!record) return false;
  const o = record.observation;
  // A concurrent newer observation (or an unlisting at the same timestamp) wins onchain.
  return o.observedAt > lookup.observation.observedAt ||
    (o.observedAt === lookup.observation.observedAt &&
      (o.keyType === 0 || encodeAbiParameters(observationParams, [o]) === lookup.encoded));
}

export async function observe(gl, source, config, profile, kid, relayBudget = 0n) {
  const address = profile === 3 ? config.sandboxVerifier : config.verifier;
  if (!address) throw Error("The requested lookup verifier is awaiting deployment.");
  const gasLimit = 2000000n,
    maxGasPrice = 4n * (await source.getGasPrice());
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
    address,
    functionName: "verify",
    args: [profile, kid, config.base.chainId],
    value: relayBudget,
    fees: { distribution, feeValue, messageAllocations },
  });
}
