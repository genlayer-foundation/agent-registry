import { createPublicKey, verify } from "node:crypto";
import { getAddress } from "viem";
import { signedRequest, visaProof } from "./faucet/proof.mjs";
import { signingText, tapFields } from "./tap-sign.mjs";

export function trialRequest(job, worker) {
  if (!/^0x[0-9a-f]{64}$/.test(job)) throw Error("Supply the Taskmarket task ID (32-byte hex).");
  const payload = { worker: getAddress(worker).toLowerCase() };
  const request = signedRequest(
    "https://genlayer-foundation.github.io/agent-registry/trials/" + job,
    payload,
  );
  return { request, body: JSON.stringify(payload) };
}

export function trialEvidence(job, worker, attestation) {
  const { request } = trialRequest(job, worker);
  const [kid] = visaProof(request, attestation);
  const headers = Object.fromEntries(
    Object.entries(attestation.headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const encoded = Buffer.from(
    JSON.stringify([job, getAddress(worker), headers["signature-input"], headers.signature]),
  ).toString("base64url");
  return { kid, encoded };
}

export function readTrial(encoded) {
  if (!/^[A-Za-z0-9_-]{1,1600}$/.test(encoded)) throw Error("Invalid trial proof.");
  const parts = JSON.parse(Buffer.from(encoded, "base64url").toString());
  if (!Array.isArray(parts) || parts.length !== 4) throw Error("Invalid trial proof.");
  const [job, worker, input, signature] = parts;
  const { request } = trialRequest(job, worker);
  const [kid, proof] = visaProof(request, {
    ok: true,
    request,
    headers: { "signature-input": input, signature },
  });
  if (
    proof.created === 0n ||
    proof.created > BigInt(Math.floor(Date.now() / 1000) + 30) ||
    proof.expires <= proof.created ||
    proof.expires - proof.created > 60n
  )
    throw Error("Invalid signature time.");
  return { job, worker: getAddress(worker), kid, signedAt: Number(proof.created), request, input, signature };
}

export function verifiesTrial(trial, publicKey) {
  const key = Buffer.from(publicKey.slice(2), "hex");
  const ec = key.length === 64;
  if (
    ec
      ? !trial.input.includes(';alg="ecdsa-p256-sha256"')
      : key.length !== 32 || !/;alg="(?:ed25519|Ed25519)"/.test(trial.input)
  )
    return false;
  const jwk = ec
    ? {
        kty: "EC",
        crv: "P-256",
        x: key.subarray(0, 32).toString("base64url"),
        y: key.subarray(32).toString("base64url"),
      }
    : { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") };
  const text = signingText(tapFields(trial.request), trial.input.slice(trial.input.indexOf("=") + 1));
  return verify(
    ec ? "sha256" : null,
    Buffer.from(text),
    { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" },
    Buffer.from(trial.signature.split(":")[1], "base64"),
  );
}
