import { deriveExternalMessageCallKey, encodeExternalMessageFeeParams } from "genlayer-js";
import { toFunctionSelector } from "viem";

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
