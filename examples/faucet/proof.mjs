import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { bytesToHex, getAddress, zeroAddress } from "viem";

// Both contracts reconstruct this Visa CLI signature profile from their action arguments.
const covered =
  '("@method" "@scheme" "@authority" "@path" "@query" "content-digest" "accept" "content-type" "signature-agent")';
const params =
  /^;created=(\d{1,12});expires=(\d{1,12});keyid="([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})";alg="(ed25519|Ed25519|ecdsa-p256-sha256)";nonce="([A-Za-z0-9+/]{43}=|[A-Za-z0-9_-]{22})";tag="agent-browser-auth"$/;
export function claimRequest(url, recipient) {
  const to = getAddress(recipient).toLowerCase();
  if (to === zeroAddress) throw Error("Provide a nonzero recipient");
  return signedRequest(url, { recipient: to });
}

export function identityRequest(chain, tokenId, owner, sequence, profile = 1) {
  return signedRequest(
    "https://genlayer-foundation.github.io/identity-links/" +
      chain.chainId +
      "/" +
      chain.identityLinks.toLowerCase(),
    {
      identityRegistry: chain.identityRegistry.toLowerCase(),
      tokenId: String(tokenId),
      owner: owner.toLowerCase(),
      profile: String(profile),
      sequence: String(sequence),
    },
  );
}

export function signedRequest(url, payload) {
  const body = JSON.stringify(payload);
  return {
    url,
    method: "POST",
    headers: [["content-type", "application/json"]],
    body_sha256: createHash("sha256").update(body).digest("base64url"),
  };
}

export function attest(request) {
  const env = { ...process.env };
  for (const key of ["FAUCET_RELAYER_KEY", "REGISTRY_DEPLOYER_KEY", "IDENTITY_OWNER_KEY", "DEMO_WALLET_KEY", "TAP_KEY_FILE"]) delete env[key];
  return JSON.parse(
    execFileSync("visa-tool", ["attest_http_request", JSON.stringify(request)], { encoding: "utf8", env }),
  );
}

export function claimArgs(request, recipient, attestation) {
  const [kid, proof] = visaProof(request, attestation);
  return [kid, getAddress(recipient), proof];
}

export function visaProof(request, attestation) {
  if (
    !attestation.ok ||
    attestation.request?.method !== request.method ||
    attestation.request.url !== request.url ||
    attestation.request.body_sha256 !== request.body_sha256
  )
    throw Error("Visa CLI did not attest the requested action");
  const headers = Object.fromEntries(
    Object.entries(attestation.headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const input = headers["signature-input"] || "";
  const label = input.split("=", 1)[0];
  const prefix = label + "=" + covered;
  const fields =
    /^(sig1|sig2)$/.test(label) && input.startsWith(prefix) && params.exec(input.slice(prefix.length));
  const signature = /^(sig1|sig2)=:([A-Za-z0-9+/]{86}==):$/.exec(headers.signature);
  if (!fields || !signature || signature[1] !== label)
    throw Error("Unexpected TAP signature profile or key ID");
  const [, created, expires, kid, algorithm, nonce] = fields;
  const short = nonce.length === 22;
  const encoding = short ? "base64url" : "base64";
  const decoded = Buffer.from(nonce, encoding);
  if ((short && algorithm !== "ecdsa-p256-sha256") || decoded.toString(encoding) !== nonce)
    throw Error("Unsupported TAP nonce");
  const word = Buffer.alloc(32);
  decoded.copy(word);
  const raw = Buffer.from(signature[2], "base64");
  return [
    kid,
    {
      created: BigInt(created),
      expires: BigInt(expires),
      nonce: bytesToHex(word),
      capitalizedAlgorithm: algorithm === "Ed25519",
      r: bytesToHex(raw.subarray(0, 32)),
      s: bytesToHex(raw.subarray(32)),
    },
  ];
}
