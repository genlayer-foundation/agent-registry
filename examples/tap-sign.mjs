import { randomBytes, sign } from "node:crypto";

export function keyAttestation(request, kid, privateKey, sandbox = false) {
  const p256 =
    privateKey.asymmetricKeyType === "ec" && privateKey.asymmetricKeyDetails.namedCurve === "prime256v1";
  if (!p256 && privateKey.asymmetricKeyType !== "ed25519") throw Error("Use an Ed25519 or P-256 key.");
  const fields = tapFields(request, sandbox);
  const headers = { "content-digest": fields["content-digest"] };
  const covered = Object.keys(fields)
    .map((k) => '"' + k + '"')
    .join(" ");
  const now = Math.floor(Date.now() / 1000);
  const params =
    "(" +
    covered +
    ");created=" +
    now +
    ";expires=" +
    (now + 60) +
    ';keyid="' +
    kid +
    '";alg="' +
    (p256 ? "ecdsa-p256-sha256" : "ed25519") +
    '";nonce="' +
    randomBytes(32).toString("base64") +
    '";tag="agent-browser-auth"';
  const base = signingText(fields, params);
  headers["signature-input"] = "sig2=" + params;
  headers.signature =
    "sig2=:" +
    sign(
      p256 ? "sha256" : null,
      Buffer.from(base),
      p256 ? { key: privateKey, dsaEncoding: "ieee-p1363" } : privateKey,
    ).toString("base64") +
    ":";
  return { ok: true, request, headers };
}

export function tapFields(request, sandbox = false) {
  const headers = {
    "content-digest": "sha-256=:" + Buffer.from(request.body_sha256, "base64url").toString("base64") + ":",
  };
  return {
    "@method": "POST",
    "@scheme": "https",
    "@authority": new URL(request.url).host,
    "@path": new URL(request.url).pathname,
    "@query": "?",
    "content-digest": headers["content-digest"],
    accept: "*/*",
    "content-type": "application/json",
    "signature-agent": sandbox
      ? '"https://sbx.agenticdirectory.visa.com"'
      : '"https://agenticdirectory.visa.com"',
  };
}

export function signingText(fields, params) {
  return [
    ...Object.entries(fields).map(([k, v]) => '"' + k + '": ' + v),
    '"@signature-params": ' + params,
  ].join("\n");
}
