import { createHash, createPublicKey, verify } from "node:crypto";
import { isAddress, zeroAddress } from "viem";

// A narrow Visa CLI attest_http_request profile for a JSON POST by a production directory UUID.
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const components = [
  "@method",
  "@scheme",
  "@authority",
  "@path",
  "@query",
  "content-digest",
  "accept",
  "content-type",
  "signature-agent",
];
const covered = components.map((x) => '"' + x + '"').join(" ");
const params = new RegExp(
  '^;created=([0-9]{1,12});expires=([0-9]{1,12});keyid="(' +
    uuid +
    ')";alg="(?:ed25519|Ed25519)";nonce="([A-Za-z0-9+/]{43}=)";tag="agent-browser-auth"$',
);
export const digest = (body) => createHash("sha256").update(body).digest("base64");
export function claimPath(chainId, faucet) {
  return "/faucets/" + chainId + "/" + faucet.toLowerCase() + "/claims";
}

export function readProof(url, headers, body, now) {
  const input = headers["signature-input"] || "";
  const start = "sig2=(" + covered + ")";
  const fields = input.startsWith(start) && params.exec(input.slice(start.length));
  const signature = /^sig2=:([A-Za-z0-9+/]{86}==):$/.exec(headers.signature || "");
  if (!fields || !signature) throw Error("Invalid Visa CLI request signature format.");
  const [, created, expires, kid, nonce] = fields;
  if (
    Number(created) > now + 30 ||
    Number(expires) <= now ||
    Number(expires) <= Number(created) ||
    Number(expires) - Number(created) > 60 ||
    Buffer.from(nonce, "base64").toString("base64") !== nonce
  ) {
    throw Error("Invalid request lifetime or nonce.");
  }
  if (
    headers.accept !== "*/*" ||
    headers["content-type"] !== "application/json" ||
    headers["signature-agent"] !== '"https://agenticdirectory.visa.com"' ||
    headers["content-digest"] !== "sha-256=:" + digest(body) + ":"
  )
    throw Error("Unexpected signed headers or body digest.");
  const { recipient } = JSON.parse(body);
  if (!isAddress(recipient) || recipient.toLowerCase() === zeroAddress) throw Error("Invalid recipient.");
  const values = {
    ...headers,
    "@method": "POST",
    "@scheme": "https",
    "@authority": url.host,
    "@path": url.pathname,
    "@query": "?",
  };
  const lines = components.map((k) => '"' + k + '": ' + values[k]);
  lines.push('"@signature-params": ' + input.slice(5));
  return {
    kid,
    recipient,
    deadline: BigInt(expires),
    bytes: Buffer.from(lines.join("\n")),
    signature: Buffer.from(signature[1], "base64"),
  };
}

export function checkSignature(proof, record) {
  const o = record?.observation;
  if (!record?.current || o.profile !== 1 || o.directory !== 1 || o.keyType !== 1 || !o.agentId)
    throw Error("No current production Visa CLI listing.");
  const publicKey = createPublicKey({
    format: "jwk",
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(o.publicKey.slice(2), "hex").toString("base64url") },
  });
  if (!verify(null, proof.bytes, publicKey, proof.signature))
    throw Error("Signature does not match the mirrored key.");
}
