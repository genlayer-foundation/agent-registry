import { createHash, createPublicKey } from "node:crypto";

export const profiles = new Map([
  ["cli", 1],
  ["tap", 2],
  ["sandbox", 3],
]);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const thumbprint = /^[A-Za-z0-9_-]{43}$/;
const production = "https://agenticdirectory.visa.com";
const sandbox = "https://sbx.agenticdirectory.visa.com";
const origins = new Map([
  ["cli", "https://auth.visacli.sh/v1/tap/registry/keys/"],
  ["tap", production + "/.well-known/jwks/keys/"],
  ["sandbox", sandbox + "/.well-known/jwks/keys/"],
]);

export class LookupError extends Error {
  constructor(status, message, retryAfterSeconds) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function validateKey(profile, kid) {
  if (
    !profiles.has(profile) ||
    typeof kid !== "string" ||
    !(uuid.test(kid) || (profile === "cli" && thumbprint.test(kid)))
  )
    throw new LookupError(400, "Supply cli, tap or sandbox and a valid key ID for that directory.");
}

function coordinate(value) {
  return (
    typeof value === "string" &&
    thumbprint.test(value) &&
    Buffer.from(value, "base64url").toString("base64url") === value
  );
}

function unexpired(value, now) {
  if (typeof value !== "string" || !/(Z|[+-]\d\d:\d\d)$/i.test(value) || !Number.isFinite(Date.parse(value)))
    throw Error("Invalid expiry");
  return Date.parse(value) > now;
}

// Match the deployed verifier's supported key formats. Only its onchain result is authoritative.
export function eligible(profile, kid, doc, now = Date.now()) {
  if (profile === "cli") {
    if (doc.simulated !== undefined && doc.simulated !== false) return false;
    const matches = doc.keys.filter((k) => k.id === kid || k.jkt === kid);
    if (matches.length !== 1) throw Error("Ambiguous CLI response");
    const k = matches[0];
    if (doc.isActive === false || ["inactive", "revoked", "expired", "paused"].includes(k.status))
      return false;
    if (
      doc.isActive !== true ||
      k.status !== "active" ||
      typeof doc.id !== "string" ||
      !doc.id.length ||
      doc.id.length > 128 ||
      k.agentId !== doc.id
    )
      throw Error("Unexpected CLI record");
    if (k.algorithm.toLowerCase() !== "ed25519") return false;
    if (![undefined, null, production, sandbox].includes(k.directory?.directoryOrigin)) return false;
    const pem = Buffer.from(k.publicKey, "base64");
    if (pem.toString("base64") !== k.publicKey) throw Error("Invalid PEM encoding");
    const lines = pem.toString("utf8").trim().split(/\r?\n/);
    if (lines[0] !== "-----BEGIN PUBLIC KEY-----" || lines.at(-1) !== "-----END PUBLIC KEY-----")
      throw Error("Expected an SPKI public key");
    const jwk = createPublicKey(pem).export({ format: "jwk" });
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519") return false;
    const der = Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      Buffer.from(jwk.x, "base64url"),
    ]);
    if (der.toString("base64") !== lines.slice(1, -1).join("")) throw Error("Unexpected Ed25519 SPKI");
    const canonical = JSON.stringify({ crv: "Ed25519", kty: "OKP", x: jwk.x });
    if (createHash("sha256").update(canonical).digest("base64url") !== k.jkt) throw Error("Key mismatch");
    return k.expirationDate === null || unexpired(k.expirationDate, now);
  }
  const k = doc.key;
  if (k.id !== kid || !["known", "trusted"].includes(doc.agent.agentType))
    throw Error("Unexpected directory record");
  if (["inactive", "revoked", "expired"].includes(k.status)) return false;
  if (k.status !== "active") throw Error("Unknown key status");
  const { kty, crv, x, y } = k.publicKeyJwk;
  const alg = k.algorithm.toLowerCase();
  return (
    unexpired(k.expirationDate, now) &&
    coordinate(x) &&
    ((alg === "ed25519" && kty === "OKP" && crv === "Ed25519") ||
      (["ecdsa-p256", "ecdsa-p256-sha256", "es256", "p-256"].includes(alg) &&
        kty === "EC" &&
        crv === "P-256" &&
        coordinate(y)))
  );
}

export async function preflight(profile, kid, fetcher = fetch) {
  validateKey(profile, kid);
  try {
    const response = await fetcher(origins.get(profile) + kid, {
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (![200, 404].includes(response.status)) throw Error("Visa unavailable");
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 131072) throw Error("Oversized directory response");
      chunks.push(chunk);
    }
    const doc = JSON.parse(Buffer.concat(chunks).toString());
    if (response.status === 200) return eligible(profile, kid, doc);
    if (
      profile === "cli"
        ? doc.code === "not_found" && doc.detail === "tap_registry_entry"
        : doc.message === "The requested key was not found"
    )
      return false;
    throw Error("Unrecognized negative response");
  } catch {
    throw new LookupError(503, "Visa could not be checked. Try again later.");
  }
}
