import { setTimeout as sleep } from "node:timers/promises";

export async function sponsoredLookup(args, endpoint, print) {
  const [profile, kid, flag] = args;
  const network = process.env.REGISTRY_NETWORK || "base";
  if (!["source", "base"].includes(network)) throw Error("Choose source or base for REGISTRY_NETWORK.");
  if (!["cli", "tap", "sandbox"].includes(profile) || !kid || args.length > 3 || (flag && flag !== "--wait"))
    throw Error("Use sponsor <cli|tap|sandbox> <key-id> [--wait].");
  const url = sponsorEndpoint(endpoint, "v1/lookups");
  const status = url.href + "/" + encodeURIComponent(profile) + "/" + encodeURIComponent(kid);
  const deadline = Date.now() + 2 * 60 * 60 * 1000;
  let method = "POST",
    state;
  for (;;) {
    const requestUrl = method === "POST" ? url.href : status;
    let response;
    try {
      response = await fetch(requestUrl, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(60000),
        ...(method === "POST" && {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ profile, kid }),
        }),
      });
    } catch (error) {
      if (flag !== "--wait" || Date.now() >= deadline) throw error;
      console.error("Sponsor connection interrupted. Retrying", method, requestUrl);
      await sleep(20000);
      continue;
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (
        flag === "--wait" &&
        [429, 500, 502, 503, 504].includes(response.status) &&
        (result.retryAfterSeconds || 0) <= 60 &&
        Date.now() < deadline
      ) {
        console.error("Sponsor temporarily unavailable. Retrying", method, requestUrl);
        await sleep(1000 * Math.max(20, result.retryAfterSeconds || 0));
        continue;
      }
      throw Error(result.error || result.message || "Sponsor HTTP " + response.status);
    }
    if (!result.state || !result.source || !result.base) throw Error("Unexpected sponsor response.");
    if (
      flag !== "--wait" ||
      (network === "source" && result.source.current) ||
      !["pending", "publishing", "mirroring", "mirror_unavailable"].includes(result.state)
    ) {
      print(result);
      if (["failed", "ineligible", "unlisted"].includes(result.state)) process.exitCode = 1;
      return;
    }
    const progress = [result.state, result.consensus].filter(Boolean).join(" ");
    if (state !== progress)
      console.error("Sponsored lookup", progress, result.transaction || result.envelope || "", status);
    if (Date.now() >= deadline) throw Error("Lookup is still pending. Resume at " + status);
    state = progress;
    method = "GET";
    await sleep(20000);
  }
}

export function sponsorEndpoint(endpoint, path) {
  if (!endpoint) throw Error("Set REGISTRY_SPONSOR_URL to your lookup sponsor's HTTP endpoint.");
  const origin = new URL(endpoint);
  if (
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    (origin.protocol !== "https:" &&
      !(origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))
  )
    throw Error("Use an HTTPS sponsor endpoint or a loopback HTTP address.");
  return new URL(path, origin.href.replace(/\/?$/, "/"));
}
