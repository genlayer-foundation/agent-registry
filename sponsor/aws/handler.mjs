import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { parseEther } from "viem";
import config from "../../deployments/testnet.json" with { type: "json" };
import { connectSponsor } from "../chain.mjs";
import { lookupResponse } from "../http.mjs";
import { preflight } from "../preflight.mjs";
import { createSponsor } from "../service.mjs";
import { dynamoLedger } from "./dynamo.mjs";

import { baseChain, baseClaims } from "../base-claims.mjs";
import { checkTrial } from "../trial.mjs";

async function secret() {
  const { SecretString } = await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: process.env.SIGNER_SECRET }),
  );
  if (!/^[a-f0-9]{64}$/.test(SecretString)) throw Error("Unexpected sponsor signer format.");
  return "0x" + SecretString;
}

async function connect() {
  const chain = await connectSponsor(config, await secret());
  const ledger = dynamoLedger(process.env.LEDGER_TABLE, chain.identity);
  const service = createSponsor({
    ledger,
    chain,
    checkVisa: preflight,
    dailyLimit: 10,
    maxFee: parseEther("0.02"),
  });
  return { service, address: chain.identity.split("/")[0] };
}

function cached(connect) {
  let value;
  return () =>
    (value ??= connect().catch((error) => {
      value = undefined;
      throw error;
    }));
}
const runtime = cached(connect);
const claims = cached(async () => {
  const chain = baseChain(config, await secret());
  return baseClaims(config, chain, dynamoLedger(process.env.LEDGER_TABLE, chain.identity));
});

export async function handler(event) {
  // Operator and scheduled invocations are separate from API Gateway's HTTP event.
  if (!event.requestContext?.http) {
    if (event.operation === "address") return { address: (await runtime()).address };
    if (event.operation === "recover") {
      await Promise.all([runtime().then((r) => r.service.recover()), claims().then((r) => r.recover())]);
      return;
    }
    throw Error("Unknown invocation.");
  }
  const body = Buffer.from(event.body || "", event.isBase64Encoded ? "base64" : "utf8");
  return lookupResponse(
    async () => (await runtime()).service,
    event.requestContext.http.method,
    event.rawPath,
    event.headers || {},
    [body],
    claims,
    (encoded) => checkTrial(config.base, encoded),
  );
}
