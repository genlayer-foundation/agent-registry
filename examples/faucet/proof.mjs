import { createHash } from "node:crypto";
import { bytesToHex, getAddress, zeroAddress } from "viem";

// The faucet independently rebuilds this Visa CLI profile from the claim arguments.
const covered =
  '("@method" "@scheme" "@authority" "@path" "@query" "content-digest" "accept" "content-type" "signature-agent")';
const params =
  /^;created=(\d{1,12});expires=(\d{1,12});keyid="([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})";alg="(ed25519|Ed25519)";nonce="([A-Za-z0-9+/]{43}=)";tag="agent-browser-auth"$/;
export function claimRequest(url, recipient) {
  const to = getAddress(recipient).toLowerCase();
  if (to === zeroAddress) throw Error("Provide a nonzero recipient");
  const body = JSON.stringify({ recipient: to });
  return {
    url,
    method: "POST",
    headers: [["content-type", "application/json"]],
    body_sha256: createHash("sha256").update(body).digest("base64url"),
  };
}

export function claimArgs(request, recipient, attestation) {
  if (
    !attestation.ok ||
    attestation.request?.method !== request.method ||
    attestation.request.url !== request.url ||
    attestation.request.body_sha256 !== request.body_sha256
  )
    throw Error("Visa CLI did not attest the requested payout");
  const input = attestation.headers["signature-input"];
  const prefix = "sig2=" + covered;
  const fields = input?.startsWith(prefix) && params.exec(input.slice(prefix.length));
  const signature = /^sig2=:([A-Za-z0-9+/]{86}==):$/.exec(attestation.headers.signature);
  if (!fields || !signature) throw Error("Expected a signed production Visa CLI directory UUID claim");
  const [, created, expires, kid, algorithm, nonce] = fields;
  const raw = Buffer.from(signature[1], "base64");
  return [
    kid,
    getAddress(recipient),
    {
      created: BigInt(created),
      expires: BigInt(expires),
      nonce: bytesToHex(Buffer.from(nonce, "base64")),
      capitalizedAlgorithm: algorithm === "Ed25519",
      r: bytesToHex(raw.subarray(0, 32)),
      s: bytesToHex(raw.subarray(32)),
    },
  ];
}
