import { LookupError, validateKey } from "./preflight.mjs";

export function createSponsor({ ledger, chain, checkVisa, dailyLimit, maxFee, now = Date.now }) {
  const pending = new Map();
  let writing = false;
  const day = () => Math.floor(now() / 86400000) * 86400000;
  async function checkBudget() {
    if ((await ledger.count(day())) >= dailyLimit) {
      const remaining = Math.ceil((day() + 86400000 - now()) / 1000);
      throw new LookupError(429, "The daily sponsorship budget is used.", remaining);
    }
  }
  const link = (network, profile, kid) =>
    `https://genlayer-foundation.github.io/agent-registry/?chain=${network}&profile=${profile}&kid=${kid}#lookup`;

  async function recover() {
    const row = await ledger.signed();
    if (!row) return;
    const receipt = await chain.broadcast(row);
    if (receipt) await ledger.update(row, receipt.hash ? "pending" : "failed", receipt.hash);
  }

  async function journal(profile, kid, raw, envelope, fee) {
    if (fee > maxFee) throw new LookupError(503, "The estimated lookup exceeds the sponsor fee limit.");
    await ledger.reserve({ profile, kid, raw, envelope, created: now(), state: "signed" }, day(), dailyLimit);
  }

  async function status(profile, kid) {
    validateKey(profile, kid);
    let row = await ledger.latest(profile, kid);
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
        await ledger.update(row, observed, null);
        row = await ledger.latest(profile, kid);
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
      if (writing) throw new LookupError(429, "Another lookup is being submitted. Retry shortly.");
      writing = true;
      try {
        if (await ledger.signed())
          throw new LookupError(429, "Another lookup is being submitted. Retry shortly.");
        await checkBudget();
        const hash = await chain.submit(profile, kid, (raw, envelope, fee) =>
          journal(profile, kid, raw, envelope, fee),
        );
        const row = await ledger.latest(profile, kid);
        await ledger.update(row, "pending", hash);
      } catch (error) {
        // A timeout after signing is ambiguous. Replay only the identical stored envelope.
        if ((await ledger.latest(profile, kid))?.state !== "signed") throw error;
      } finally {
        writing = false;
      }
      const row = await ledger.latest(profile, kid);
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
