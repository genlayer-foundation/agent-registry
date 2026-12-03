import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { parseEther } from "viem";
import config from "../../deployments/testnet.json" with { type: "json" };
import { connectSponsor } from "../chain.mjs";
import { lookupResponse } from "../http.mjs";
import { preflight } from "../preflight.mjs";
import { createSponsor } from "../service.mjs";
import { dynamoLedger } from "./dynamo.mjs";

async function connect() {
  const { SecretString } = await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: process.env.SIGNER_SECRET }),
  );
  if (!/^[a-f0-9]{64}$/.test(SecretString)) throw Error("Unexpected sponsor signer format.");
  const chain = await connectSponsor(config, "0x" + SecretString);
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

let connected;
function runtime() {
  return (connected ??= connect().catch((error) => {
    connected = undefined;
    throw error;
  }));
}

export async function handler(event) {
  // Operator and scheduled invocations are separate from API Gateway's HTTP event.
  if (!event.requestContext?.http) {
    const { service, address } = await runtime();
    if (event.operation === "address") return { address };
    if (event.operation === "recover") {
      await service.recover();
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
  );
}
