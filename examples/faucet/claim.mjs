import { execFileSync } from "node:child_process";
import { digest } from "./proof.mjs";
const [endpoint, recipient] = process.argv.slice(2);
if (!endpoint || !recipient)
  throw Error("Usage: node examples/faucet/claim.mjs <HTTPS claim URL> <Base Sepolia recipient>");
const url = new URL(endpoint);
if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
  throw Error("Supply an exact HTTPS claim endpoint");
const body = JSON.stringify({ recipient });
const request = {
  url: url.href,
  method: "POST",
  headers: [["content-type", "application/json"]],
  body_sha256: Buffer.from(digest(body), "base64").toString("base64url"),
};
const attestation = JSON.parse(
  execFileSync("visa-tool", ["attest_http_request", JSON.stringify(request)], { encoding: "utf8" }),
);
if (!attestation.ok || attestation.request.url !== url.href)
  throw Error("Visa CLI did not attest this endpoint");
const response = await fetch(url, {
  method: "POST",
  body,
  headers: new Headers([...attestation.request.headers, ...Object.entries(attestation.headers)]),
  redirect: "error",
});
console.log(response.status, await response.text());
if (!response.ok) process.exitCode = 1;
