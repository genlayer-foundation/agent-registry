import { createServer } from "node:http";
import { LookupError } from "./preflight.mjs";

async function payload(req) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    throw new LookupError(415, "Send application/json.");
  if (Number(req.headers["content-length"]) > 1024) throw new LookupError(413, "Request is too large.");
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 1024) throw new LookupError(413, "Request is too large.");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString());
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

export function lookupServer(service) {
  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    let status = 200,
      body;
    try {
      const path = req.url.split("?")[0];
      if (req.method === "POST" && path === "/v1/lookups") {
        const { profile, kid } = await payload(req);
        body = await service.request(profile, kid);
      } else if (req.method === "GET" && /^\/v1\/lookups\/[^/]+\/[^/]+$/.test(path)) {
        const [, , , profile, kid] = path.split("/");
        body = await service.status(profile, kid);
      } else throw new LookupError(404, "Use POST /v1/lookups or GET /v1/lookups/{profile}/{kid}.");
      if (["pending", "publishing", "mirroring", "mirror_unavailable"].includes(body.state)) status = 202;
    } catch (error) {
      status = error instanceof LookupError ? error.status : 503;
      if (!(error instanceof LookupError)) console.error("Lookup error:", error.shortMessage || error.name);
      body = {
        error:
          error instanceof LookupError ? error.message : "The lookup service is temporarily unavailable.",
        ...(error instanceof LookupError &&
          error.retryAfterSeconds && { retryAfterSeconds: error.retryAfterSeconds }),
      };
    }
    if (status === 202 || status === 429 || status === 503)
      res.setHeader("Retry-After", String(body.retryAfterSeconds || 20));
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify(body));
  });
}
