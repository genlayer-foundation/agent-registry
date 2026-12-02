import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

// Registers only in a Basis Theory Test tenant and the Visa Agent Directory sandbox.
const { BT_API_KEY_FILE, AGENT_DOMAIN, AGENT_CONTACT_EMAIL, TAP_KEY_FILE } = process.env;
if (!BT_API_KEY_FILE || !AGENT_DOMAIN || !AGENT_CONTACT_EMAIL || !TAP_KEY_FILE)
  throw Error("Set BT_API_KEY_FILE, AGENT_DOMAIN, AGENT_CONTACT_EMAIL and TAP_KEY_FILE locally.");
const domain = new URL(AGENT_DOMAIN);
if (domain.protocol !== "https:" || domain.href !== domain.origin + "/")
  throw Error("AGENT_DOMAIN must be the HTTPS origin of a host you control.");
const file = resolve(TAP_KEY_FILE);
await mkdir(dirname(file), { recursive: true, mode: 0o700 });
try {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  await writeFile(file, privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
} catch (error) {
  if (error.code !== "EEXIST") throw error;
}
const signingKey = createPrivateKey(await readFile(file));
if (signingKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw Error("Expected a P-256 demo key.");
const publicKey = createPublicKey(signingKey);
const response = await fetch("https://api.test.basistheory.com/agentic/agents", {
  method: "POST",
  redirect: "error",
  signal: AbortSignal.timeout(30000),
  headers: {
    "BT-API-KEY": (await readFile(BT_API_KEY_FILE, "utf8")).trim(),
    "BT-Visa-Agent-Registry": "sandbox",
    "Content-Type": "application/json",
    "User-Agent": "GenLayer-Visa-Agent-Registry/1.0",
  },
  body: JSON.stringify({
    name: "GenLayer sandbox faucet agent",
    domain: domain.origin,
    contact_email: AGENT_CONTACT_EMAIL,
    keys: [
      {
        public_key: publicKey.export({ type: "spki", format: "pem" }),
        algorithm: "ecdsa-p256",
        expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
      },
    ],
  }),
});
if (!response.ok) {
  const error = await response.json().catch(() => ({}));
  const code = error.code || error.error || error.title || "";
  throw Error(
    "Basis Theory sandbox registration returned HTTP " +
      response.status +
      (typeof code === "string" ? " " + code.slice(0, 120) : ""),
  );
}
const registered = await response.json();
const kid = registered.keys?.[0]?.network_key_ids?.visa;
if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(kid || ""))
  throw Error("Basis Theory did not return a Visa directory UUID.");
const url = "https://sbx.agenticdirectory.visa.com/.well-known/jwks/keys/" + kid;
console.log("Visa sandbox key ID", kid, "Basis Theory agent", registered.id);
const listing = await fetch(url, { redirect: "error" });
if (!listing.ok) throw Error("Sandbox public key lookup returned HTTP " + listing.status);
const key = (await listing.json()).key;
const jwk = publicKey.export({ format: "jwk" });
if (
  key.id !== kid ||
  key.status !== "active" ||
  key.publicKeyJwk?.x !== jwk.x ||
  key.publicKeyJwk?.y !== jwk.y
)
  throw Error("The published sandbox key differs from the local signer.");
console.log("The Visa Agent Directory sandbox lists the local signing key:", url);
