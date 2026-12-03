import { DatabaseSync } from "node:sqlite";
import { LookupError } from "./preflight.mjs";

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
  const recent = db.prepare("SELECT * FROM attempts WHERE profile=? AND kid=? ORDER BY id DESC LIMIT 1");
  const signed = db.prepare("SELECT * FROM attempts WHERE state='signed' LIMIT 1");
  const count = db.prepare("SELECT count(*) AS n FROM attempts WHERE created>=?");
  const add = db.prepare(
    "INSERT INTO attempts(profile,kid,created,raw,envelope,state) VALUES (?,?,?,?,?,'signed')",
  );
  const update = db.prepare(
    "UPDATE attempts SET state=?, hash=coalesce(?,hash) WHERE envelope=? AND state=?",
  );
  return {
    close: () => db.close(),
    latest: (profile, kid) => recent.get(profile, kid),
    signed: () => signed.get(),
    count: (day) => count.get(day).n,
    reserve(row, day, limit) {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (count.get(day).n >= limit || signed.get())
          throw new LookupError(429, "Sponsor is busy or at its daily limit.");
        add.run(row.profile, row.kid, row.created, row.raw, row.envelope);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    update(row, state, hash) {
      update.run(state, hash, row.envelope, row.state);
    },
  };
}
