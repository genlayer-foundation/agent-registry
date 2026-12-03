import { createServer } from "node:http";
import { LookupError } from "./preflight.mjs";

async function payload(chunks, headers) {
  if (headers["content-type"]?.split(";")[0] !== "application/json")
    throw new LookupError(415, "Send application/json.");
  if (Number(headers["content-length"]) > 1024) throw new LookupError(413, "Request is too large.");
  let bytes = 0;
  const parts = [];
  for await (const chunk of chunks) {
    bytes += chunk.length;
    if (bytes > 1024) throw new LookupError(413, "Request is too large.");
    parts.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(parts).toString());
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
  throw new LookupError(400, "Send only profile and kid.");
}

export async function lookupResponse(getService, method, path, headers, chunks) {
  let statusCode = 200,
    body;
  try {
    if (method === "POST" && path === "/v1/lookups") {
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

export function lookupServer(service) {
  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    const result = await lookupResponse(() => service, req.method, req.url.split("?")[0], req.headers, req);
    res.writeHead(result.statusCode, result.headers);
    res.end(result.body);
  });
}
