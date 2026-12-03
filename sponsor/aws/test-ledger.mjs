import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from "@aws-sdk/client-dynamodb";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { keccak256 } from "viem";
import { dynamoLedger } from "./dynamo.mjs";

// Exercise DynamoDB's conditional transaction semantics using an isolated, temporary table.
const table = "agent-registry-ledger-test-" + randomUUID();
const db = new DynamoDBClient({});
const wallet = privateKeyToAccount(generatePrivateKey());
const day = Math.floor(Date.now() / 86400000) * 86400000;
async function attempt(nonce) {
  const kid = randomUUID();
  const raw = await wallet.signTransaction({
    chainId: 4221,
    nonce,
    gas: 21000n,
    gasPrice: 1n,
    to: wallet.address,
    value: 0n,
    data: keccak256(Buffer.from(kid)),
  });
  return { profile: "sandbox", kid, raw, envelope: keccak256(raw), created: Date.now(), state: "signed" };
}
await db.send(
  new CreateTableCommand({
    TableName: table,
    BillingMode: "PAY_PER_REQUEST",
    KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
    AttributeDefinitions: [{ AttributeName: "id", AttributeType: "S" }],
  }),
);
try {
  await waitUntilTableExists({ client: db, maxWaitTime: 60, minDelay: 1, maxDelay: 3 }, { TableName: table });
  for (let round = 0; round < 8; round++) {
    const ledger = dynamoLedger(table, wallet.address + "/" + round);
    const requests = await Promise.all([attempt(0), attempt(0)]);
    let results;
    for (let retry = 0; retry < 4; retry++) {
      results = await Promise.allSettled(requests.map((row) => ledger.reserve(row, day, 2)));
      if (results.some((r) => r.status === "fulfilled")) break;
      for (const r of results) assert.equal(r.reason.status, 429, r.reason.message);
      await sleep(100 * (retry + 1));
    }
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const winner = requests[results.findIndex((r) => r.status === "fulfilled")];
    const loser = requests.find((r) => r !== winner);
    assert.equal((await ledger.signed()).envelope, winner.envelope);
    await ledger.update(winner, "pending", "test-hash");
    assert.equal(await ledger.signed(), undefined);
    // A losing invocation resumes after the winner has already broadcast and cleared the lock.
    await assert.rejects(ledger.reserve(loser, day, 2), (e) => e.status === 429);
    assert.equal(await ledger.latest(loser.profile, loser.kid), undefined);
    assert.equal(await ledger.count(day), 1);
    const next = await attempt(1);
    await ledger.reserve(next, day, 2);
    await ledger.update(next, "pending", "second-test-hash");
    const overBudget = await attempt(2);
    await assert.rejects(ledger.reserve(overBudget, day, 2), (e) => e.status === 429);
    assert.equal(await ledger.count(day), 2);
  }
  console.log(
    "Concurrent and stale duplicate nonces rejected. Two distinct nonces consumed exactly two slots.",
  );
} finally {
  await db.send(new DeleteTableCommand({ TableName: table }));
}
