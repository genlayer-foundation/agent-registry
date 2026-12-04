import { createServer } from "node:http";
import { LookupError } from "./preflight.mjs";

async function payload(chunks, headers, claim = false) {
  if (headers["content-type"]?.split(";")[0] !== "application/json")
    throw new LookupError(415, "Send application/json.");
  if (Number(headers["content-length"]) > (claim ? 4096 : 1024)) throw new LookupError(413, "Request is too large.");
  let bytes = 0;
  const parts = [];
  for await (const chunk of chunks) {
    bytes += chunk.length;
    if (bytes > (claim ? 4096 : 1024)) throw new LookupError(413, "Request is too large.");
    parts.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(parts).toString());
    if (claim && body && typeof body === "object" && !Array.isArray(body)) return body;
    if (
      body &&
      Object.keys(body).length === 2 &&
      Object.hasOwn(body, "kid") &&
      Object.hasOwn(body, "profile")
    )
      return body;
  } catch {
    /* Report the public request contract below. */
  }
  throw new LookupError(400, claim ? "Send a signed faucet claim." : "Send only profile and kid.");
}

export async function lookupResponse(getService, method, path, headers, chunks, getClaims, checkTrial) {
  let statusCode = 200,
    body;
  try {
    if (getClaims && method === "POST" && path === "/v1/claims") {
      const claim = await payload(chunks, headers, true);
      body = await (await getClaims()).request(claim);
    } else if (checkTrial && method === "GET" && path.startsWith("/v1/trials/")) {
      body = await checkTrial(path.slice("/v1/trials/".length));
    } else if (method === "POST" && path === "/v1/lookups") {
      const { profile, kid } = await payload(chunks, headers);
      body = await (await getService()).request(profile, kid);
    } else if (method === "GET" && /^\/v1\/lookups\/[^/]+\/[^/]+$/.test(path)) {
      const [, , , profile, kid] = path.split("/");
      body = await (await getService()).status(profile, kid);
    } else throw new LookupError(404, "Use POST /v1/lookups or GET /v1/lookups/{profile}/{kid}.");
    if (["pending", "publishing", "mirroring", "mirror_unavailable"].includes(body.state)) statusCode = 202;
  } catch (error) {
    statusCode = error instanceof LookupError ? error.status : 503;
    if (!(error instanceof LookupError)) console.error("Lookup error:", error.shortMessage || error.name);
    body = {
      error: error instanceof LookupError ? error.message : "The lookup service is temporarily unavailable.",
    };
    if (error instanceof LookupError && error.retryAfterSeconds)
      body.retryAfterSeconds = error.retryAfterSeconds;
  }
  const responseHeaders = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if ([202, 429, 503].includes(statusCode))
    responseHeaders["Retry-After"] = String(body.retryAfterSeconds || 20);
  return { statusCode, headers: responseHeaders, body: JSON.stringify(body) };
}

export function lookupServer(service, claims, checkTrial) {
  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    const result = await lookupResponse(() => service, req.method, req.url.split("?")[0], req.headers, req, claims && (() => claims), checkTrial);
    res.writeHead(result.statusCode, result.headers);
    res.end(result.body);
  });
}
