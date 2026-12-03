import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, generateKeyPairSync } from "node:crypto";
import { createSponsor } from "../service.mjs";
import { openLedger } from "../sqlite.mjs";
import { eligible, preflight, validateKey } from "../preflight.mjs";
import { lookupServer } from "../http.mjs";
import { sponsoredLookup } from "../../examples/sponsored-lookup.mjs";

const kid = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const missing = { current: false, revision: "0", observedAt: 0 };
const listed = { current: true, revision: "1", observedAt: 100 };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "visa-sponsor-test-"));
  const path = join(dir, "ledger");
  let db, service;
  const state = {
    approvals: 0,
    paid: 0,
    permitted: true,
    fee: 8n,
    now: 100000000,
    source: missing,
    base: missing,
    outcome: null,
    failAfterSign: false,
  };
  const chain = {
    records: async () => ({ source: state.source, base: state.base }),
    outcome: async () => ({ outcome: state.outcome, consensus: state.outcome ? "FINALIZED" : "ACCEPTED" }),
    async submit(profile, id, journal) {
      state.approvals++;
      await journal("signed-" + id, "envelope-" + state.approvals, state.fee);
      state.paid++;
      if (state.failAfterSign) throw Error("RPC timeout after signing");
      return "consensus-" + id;
    },
    async broadcast(row) {
      assert.equal(row.raw, "signed-" + row.kid);
      return { hash: "consensus-" + row.kid };
    },
  };
  function restart() {
    db?.close();
    db = openLedger(path, "test");
    service = createSponsor({
      ledger: db,
      chain,
      dailyLimit: 1,
      maxFee: 10n,
      now: () => state.now,
      checkVisa: async () => state.permitted,
    });
    return service;
  }
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  return { state, service: restart(), restart };
}

test("parallel requests share one payment through restart, finality and mirror delivery", async (t) => {
  const f = fixture(t);
  const results = await Promise.all(Array.from({ length: 8 }, () => f.service.request("tap", kid)));
  assert.equal(f.state.paid, 1);
  assert.ok(results.every((r) => r.transaction === "consensus-" + kid));
  const recovered = f.restart();
  const pending = await recovered.request("tap", kid);
  assert.equal(pending.state, "pending");
  assert.equal(pending.consensus, "ACCEPTED");
  f.state.outcome = "publishing";
  assert.equal((await recovered.request("tap", kid)).state, "publishing");
  f.state.source = listed;
  f.state.outcome = "published";
  assert.equal((await recovered.request("tap", kid)).state, "mirroring");
  f.state.base = { current: null, revision: null, observedAt: null };
  assert.equal((await recovered.request("tap", kid)).state, "mirror_unavailable");
  f.state.base = listed;
  const mirrored = await recovered.request("tap", kid);
  assert.equal(mirrored.state, "current");
  assert.equal(mirrored.consensus, "FINALIZED");
  assert.equal(f.state.paid, 1);
});

test("signed envelope survives a lost RPC response and a process restart", async (t) => {
  const f = fixture(t);
  f.state.failAfterSign = true;
  const first = await f.service.request("sandbox", kid);
  assert.equal(first.transaction, null);
  const restarted = f.restart();
  assert.equal((await restarted.request("sandbox", kid)).envelope, first.envelope);
  await restarted.recover();
  assert.equal((await restarted.status("sandbox", kid)).transaction, "consensus-" + kid);
  assert.equal(f.state.paid, 1);
});

test("existing and ineligible keys skip signing; per-call and daily limits survive restart", async (t) => {
  const f = fixture(t);
  f.state.source = listed;
  f.state.base = listed;
  assert.equal((await f.service.request("cli", kid)).state, "current");
  f.state.source = missing;
  f.state.base = missing;
  f.state.permitted = false;
  assert.equal((await f.service.request("cli", kid)).state, "ineligible");
  assert.equal(f.state.approvals, 0);
  f.state.permitted = true;
  f.state.fee = 11n;
  await assert.rejects(f.service.request("tap", kid), /fee limit/);
  f.state.fee = 8n;
  await f.service.request("tap", kid);
  const s = f.restart();
  await assert.rejects(s.request("tap", other), /budget/);
  f.state.outcome = "failed";
  assert.equal((await s.request("tap", kid)).state, "failed");
  f.state.now += 86400000;
  assert.equal((await s.request("tap", other)).state, "pending");
  assert.equal(f.state.paid, 2);
});

test("Visa preflight distinguishes unsupported, expired and absent keys from an outage", async () => {
  const key = {
    id: kid,
    status: "active",
    algorithm: "ES256",
    publicKeyJwk: { kty: "EC", crv: "P-256", x: "A".repeat(43), y: "A".repeat(43) },
    expirationDate: "2030-01-01T00:00:00Z",
  };
  const doc = { agent: { agentType: "known" }, key };
  assert.ok(eligible("sandbox", kid, doc, 0));
  assert.equal(eligible("sandbox", kid, doc, Date.UTC(2031, 0)), false);
  assert.equal(eligible("tap", kid, { ...doc, key: { ...key, algorithm: "rsa" } }, 0), false);
  assert.throws(() => validateKey("tap", "https://example.com/"));
  assert.equal(
    await preflight("tap", kid, async () =>
      Response.json({ message: "The requested key was not found" }, { status: 404 }),
    ),
    false,
  );
  for (const response of [
    new Response("", { status: 404 }),
    new Response("", { status: 429 }),
    Response.json({}),
  ])
    await assert.rejects(
      preflight("tap", kid, async () => response),
      (e) => e.status === 503,
    );
  const pub = generateKeyPairSync("ed25519").publicKey;
  const x = pub.export({ format: "jwk" }).x;
  const jkt = createHash("sha256")
    .update(JSON.stringify({ crv: "Ed25519", kty: "OKP", x }))
    .digest("base64url");
  const cli = {
    id: "agent",
    isActive: true,
    keys: [
      {
        id: kid,
        jkt,
        agentId: "agent",
        status: "active",
        expirationDate: null,
        algorithm: "Ed25519",
        publicKey: Buffer.from(pub.export({ type: "spki", format: "pem" })).toString("base64"),
      },
    ],
  };
  assert.ok(eligible("cli", jkt, cli));
  assert.ok(eligible("cli", kid, cli));
  assert.equal(eligible("cli", kid, { ...cli, simulated: true }), false);
});

test("the source can be sponsored while Base is unavailable, including for a previously inactive key", async (t) => {
  const { service, state } = fixture(t);
  state.source = { ...missing, revision: "2" };
  state.base = { current: null, revision: null, observedAt: null };
  assert.equal((await service.status("tap", kid)).state, "inactive");
  assert.equal((await service.request("tap", kid)).state, "pending");
  state.source = { ...listed, revision: "3" };
  state.outcome = "published";
  const result = await service.request("tap", kid);
  assert.equal(result.state, "mirror_unavailable");
  assert.equal(result.source.current, true);
  assert.equal(result.base.current, null);
  assert.equal(state.paid, 1);
});

test("independent concurrent requests cannot spend beyond the daily limit", async (t) => {
  const { service, state } = fixture(t);
  const attempts = await Promise.allSettled([service.request("tap", kid), service.request("tap", other)]);
  assert.equal(attempts.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(attempts.find((item) => item.status === "rejected").reason.status, 429);
  assert.equal(state.paid, 1);
});

test("HTTP API works for an unauthenticated caller and rejects payment or URL overrides", async (t) => {
  const { service, state } = fixture(t);
  const server = lookupServer(service);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port + "/v1/lookups";
  const post = (data) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
  assert.equal((await post({ profile: "tap", kid, to: "elsewhere" })).status, 400);
  assert.equal((await post({ profile: "tap", kid: "example.org" })).status, 400);
  assert.equal((await (await fetch(url + "/tap/" + kid)).json()).state, "not_requested");
  assert.equal(state.paid, 0);
  assert.equal((await post({ profile: "tap", kid })).status, 202);
  assert.equal((await (await fetch(url + "/tap/" + kid)).json()).state, "pending");
  assert.equal(state.paid, 1);
  state.source = listed;
  state.base = listed;
  let agentResult;
  await sponsoredLookup(["tap", kid, "--wait"], "http://127.0.0.1:" + server.address().port, (result) => {
    agentResult = result;
  });
  assert.equal(agentResult.state, "current");
  assert.equal(agentResult.transaction, "consensus-" + kid);
  assert.equal(state.paid, 1);
});
