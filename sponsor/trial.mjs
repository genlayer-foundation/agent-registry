import { readTrial, verifiesTrial } from "../examples/trial.mjs";
import { connect, keyId } from "../explorer/registry.js";
import { LookupError } from "./preflight.mjs";

export async function checkTrial(base, encoded) {
  let trial;
  try {
    trial = readTrial(encoded);
  } catch {
    throw new LookupError(400, "Invalid job proof.");
  }
  const session = await connect(base);
  const id = keyId(2, trial.kid);
  const record = await session.record(id);
  if (
    !record?.current ||
    record.observation.directory !== 1 ||
    !verifiesTrial(trial, record.observation.publicKey)
  )
    throw new LookupError(
      422,
      "This job proof does not match a current production Visa directory key on Base.",
    );
  return {
    verified: true,
    job: trial.job,
    worker: trial.worker,
    kid: trial.kid,
    signedAt: trial.signedAt,
    chainId: base.chainId,
    registry: base.registry,
    recordId: id,
    block: String(session.block.number),
  };
}
