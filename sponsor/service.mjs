import { DatabaseSync } from "node:sqlite";
import { LookupError, validateKey } from "./preflight.mjs";

export function openLedger(path, identity) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS config (identity TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS attempts (
      id INTEGER PRIMARY KEY, profile TEXT NOT NULL, kid TEXT NOT NULL, created INTEGER NOT NULL,
      raw TEXT NOT NULL, envelope TEXT NOT NULL UNIQUE, hash TEXT, state TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS by_key ON attempts(profile,kid,id);
    CREATE UNIQUE INDEX IF NOT EXISTS active_key ON attempts(profile,kid) WHERE state IN ('signed','pending');
    CREATE UNIQUE INDEX IF NOT EXISTS next_nonce ON attempts(state) WHERE state='signed';`);
  db.prepare("INSERT INTO config SELECT ? WHERE NOT EXISTS (SELECT 1 FROM config)").run(identity);
  if (db.prepare("SELECT identity FROM config").get().identity !== identity)
    throw Error("This ledger belongs to a different sponsor or registry.");
  return db;
}

export function createSponsor({ db, chain, checkVisa, dailyLimit, maxFee, now = Date.now }) {
  const recent = db.prepare("SELECT * FROM attempts WHERE profile=? AND kid=? ORDER BY id DESC LIMIT 1");
  const signed = db.prepare("SELECT * FROM attempts WHERE state='signed' LIMIT 1");
  const count = db.prepare("SELECT count(*) AS n FROM attempts WHERE created>=?");
  const add = db.prepare(
    "INSERT INTO attempts(profile,kid,created,raw,envelope,state) VALUES (?,?,?,?,?,'signed')",
  );
  const update = db.prepare("UPDATE attempts SET state=?, hash=coalesce(?,hash) WHERE id=? AND state=?");
  const pending = new Map();
  let writing = false;
  const day = () => Math.floor(now() / 86400000) * 86400000;
  function checkBudget() {
    if (count.get(day()).n >= dailyLimit) {
      const remaining = Math.ceil((day() + 86400000 - now()) / 1000);
      throw new LookupError(429, "The daily sponsorship budget is used.", remaining);
    }
  }
  const link = (network, profile, kid) =>
    `https://genlayer-foundation.github.io/agent-registry/?chain=${network}&profile=${profile}&kid=${kid}#lookup`;

  async function recover() {
    const row = signed.get();
    if (!row) return;
    const receipt = await chain.broadcast(row);
    if (receipt) update.run(receipt.hash ? "pending" : "failed", receipt.hash, row.id, "signed");
  }

  function journal(profile, kid, raw, envelope, fee) {
    if (fee > maxFee) throw new LookupError(503, "The estimated lookup exceeds the sponsor fee limit.");
    db.exec("BEGIN IMMEDIATE");
    try {
      checkBudget();
      if (signed.get()) throw new LookupError(429, "Another lookup is being submitted. Retry shortly.");
      add.run(profile, kid, now(), raw, envelope);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  async function status(profile, kid) {
    validateKey(profile, kid);
    let row = recent.get(profile, kid);
    const records = await chain.records(profile, kid);
    let state;
    let consensus = ["published", "unlisted"].includes(row?.state) ? "FINALIZED" : undefined;
    if (records.source.current) {
      if (records.base.current === null) state = "mirror_unavailable";
      else
        state =
          records.base.current && records.base.revision === records.source.revision ? "current" : "mirroring";
    } else state = records.source.revision === "0" ? "not_requested" : "inactive";
    // A previous positive observation can expire or be challenged. Always consult the registries again.
    if (row?.state === "pending") {
      const progress = await chain.outcome(row.hash, profile, kid, records.source);
      const observed = progress.outcome;
      consensus = progress.consensus;
      if (observed === "publishing" && !records.source.current) state = "publishing";
      else if (observed && observed !== "publishing") {
        update.run(observed, null, row.id, "pending");
        row = recent.get(profile, kid);
      }
    }
    if (!records.source.current && state !== "publishing" && row) {
      if (["signed", "pending"].includes(row.state)) state = "pending";
      else if (row.state === "failed" || row.state === "unlisted") state = row.state;
    }
    const retrySeconds =
      row && ["failed", "unlisted"].includes(state) ? Math.ceil((row.created + 3600000 - now()) / 1000) : 0;
    return {
      profile,
      kid,
      state,
      statusPath: `/v1/lookups/${profile}/${kid}`,
      source: { ...records.source, url: link("source", profile, kid) },
      base: { ...records.base, url: link("base", profile, kid) },
      ...(row && { envelope: row.envelope, transaction: row.hash }),
      ...(consensus && { consensus }),
      ...(retrySeconds > 0 && { retryAfterSeconds: retrySeconds }),
    };
  }

  async function request(profile, kid) {
    validateKey(profile, kid);
    const key = profile + "/" + kid;
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= 12) throw new LookupError(429, "Sponsor is busy. Retry later.");
    const run = async () => {
      const result = await status(profile, kid);
      if (
        !["not_requested", "inactive", "unlisted", "failed"].includes(result.state) ||
        result.retryAfterSeconds
      )
        return result;
      if (!(await checkVisa(profile, kid))) return { ...result, state: "ineligible" };
      if (writing || signed.get())
        throw new LookupError(429, "Another lookup is being submitted. Retry shortly.");
      checkBudget();
      writing = true;
      try {
        const hash = await chain.submit(profile, kid, (raw, envelope, fee) =>
          journal(profile, kid, raw, envelope, fee),
        );
        update.run("pending", hash, recent.get(profile, kid).id, "signed");
      } catch (error) {
        // A timeout after signing is ambiguous. Replay only the identical stored envelope.
        if (recent.get(profile, kid)?.state !== "signed") throw error;
      } finally {
        writing = false;
      }
      const row = recent.get(profile, kid);
      return {
        profile,
        kid,
        state: "pending",
        statusPath: result.statusPath,
        source: result.source,
        base: result.base,
        envelope: row.envelope,
        transaction: row.hash,
      };
    };
    const work = run().finally(() => pending.delete(key));
    pending.set(key, work);
    return work;
  }
  return { request, status, recover };
}
