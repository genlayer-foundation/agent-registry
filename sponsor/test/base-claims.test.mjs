import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { openLedger } from "../sqlite.mjs";
import { baseClaims, claimCall } from "../base-claims.mjs";
import { keyAttestation } from "../../examples/tap-sign.mjs";
import { claimRequest } from "../../examples/faucet/proof.mjs";
import { trialEvidence, trialRequest, readTrial, verifiesTrial } from "../../examples/trial.mjs";

const config = { directoryFaucet: "0x" + "11".repeat(20), faucet: "0x" + "22".repeat(20) };
const recipient = "0x" + "33".repeat(20);
const kid = randomUUID();
const { privateKey } = generateKeyPairSync("ed25519");
function claim(profile = "tap") {
  const directory = ["tap", "sandbox"].includes(profile);
  const target = directory ? config.directoryFaucet : config.faucet;
  const req = claimRequest(
    "https://genlayer-foundation.github.io/faucets/84532/" + target + "/claims",
    recipient,
  );
  return {
    profile,
    recipient,
    attestation: keyAttestation(req, kid, privateKey, profile === "sandbox"),
    ...(profile === "issuer" && { issuer: recipient }),
  };
}
test("every supported claim fixes the chain, target, recipient and ABI", () => {
  for (const profile of ["tap", "sandbox", "cli", "issuer"]) {
    const body = claim(profile);
    assert.equal(
      claimCall(config, body).to,
      ["tap", "sandbox"].includes(profile) ? config.directoryFaucet : config.faucet,
    );
    for (const extra of [
      { recipient: config.faucet },
      { value: "1" },
      { data: "0xab" },
      { profile: "mainnet" },
    ])
      assert.throws(() => claimCall(config, { ...body, ...extra }), { status: 400 });
  }
});
test("an interrupted send reuses the reserved bytes; invalid, stale and over-budget claims never broadcast", async () => {
  const ledger = openLedger(":memory:", "base-test");
  let prepared = 0,
    sent = 0,
    mined = false;
  const chain = {
    prepare: async () => {
      prepared++;
      return "0x01";
    },
    broadcast: async () => {
      if (!sent++) throw Error("connection lost");
    },
    receipt: async () => (mined ? { status: "success" } : undefined),
  };
  const relay = baseClaims(config, chain, ledger);
  const body = claim();
  await assert.rejects(relay.request(body), /connection lost/);
  const tx = await relay.request(body);
  assert.equal(tx.state, "pending");
  await assert.rejects(relay.request(claim()), { status: 429 });
  mined = true;
  await relay.recover();
  assert.deepEqual(await relay.request(body), { state: "confirmed", transaction: tx.transaction });
  assert.equal(prepared, 1);
  assert.equal(await ledger.count(0), 1);
  await assert.rejects(baseClaims(config, chain, ledger, () => Date.now() + 65000).request(claim()), {
    status: 422,
  });
  await assert.rejects(baseClaims(config, chain, { ...ledger, count: () => 10 }).request(claim()), {
    status: 429,
  });
  await assert.rejects(
    baseClaims(
      config,
      {
        ...chain,
        prepare: async () => {
          throw Error("reverted");
        },
      },
      ledger,
    ).request(claim()),
    /reverted/,
  );
  assert.equal(prepared, 1);
  ledger.close();
});
for (const alg of ["ed25519", "ec"])
  test("job and worker are bound to the current " + alg + " key", () => {
    const keys = generateKeyPairSync(alg, alg === "ec" ? { namedCurve: "prime256v1" } : {});
    const job = "0x" + "44".repeat(32);
    const jwk = keys.publicKey.export({ format: "jwk" });
    const pub =
      "0x" +
      Buffer.concat([jwk.x, jwk.y].filter(Boolean).map((s) => Buffer.from(s, "base64url"))).toString("hex");
    const att = keyAttestation(trialRequest(job, recipient).request, kid, keys.privateKey);
    const { encoded } = trialEvidence(job, recipient, att);
    assert.equal(verifiesTrial(readTrial(encoded), pub), true);
    for (const [i, v] of [
      [0, "0x" + "55".repeat(32)],
      [1, config.faucet],
    ]) {
      const parts = JSON.parse(Buffer.from(encoded, "base64url"));
      parts[i] = v;
      assert.equal(
        verifiesTrial(readTrial(Buffer.from(JSON.stringify(parts)).toString("base64url")), pub),
        false,
      );
    }
  });
