import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { parseTransaction } from "viem";
import { LookupError } from "../preflight.mjs";

export function dynamoLedger(table, identity) {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const key = (name) => ({ id: identity + "#" + name });
  const record = (profile, kid) => key(profile + "/" + kid);
  const lock = key("signed");
  const budget = (day) => key("budget/" + day);
  async function get(Key) {
    return (await client.send(new GetCommand({ TableName: table, Key, ConsistentRead: true }))).Item;
  }
  const conditional = (e) =>
    e.name === "TransactionCanceledException" &&
    e.CancellationReasons?.some((x) => x.Code === "ConditionalCheckFailed");
  return {
    latest: (profile, kid) => get(record(profile, kid)),
    signed: () => get(lock),
    count: async (day) => (await get(budget(day)))?.total || 0,
    async reserve(row, day, limit) {
      // A concurrent signer can prepare its envelope before another invocation releases the signed lock.
      // Remember the nonce after release so only one envelope for that nonce can ever be broadcast.
      const { nonce } = parseTransaction(row.raw);
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: table,
                  Key: key("nonce"),
                  UpdateExpression: "SET #n=:nonce",
                  ConditionExpression: "attribute_not_exists(#n) OR #n < :nonce",
                  ExpressionAttributeNames: { "#n": "lastNonce" },
                  ExpressionAttributeValues: { ":nonce": nonce },
                },
              },
              {
                Put: {
                  TableName: table,
                  Item: { ...record(row.profile, row.kid), ...row },
                  ConditionExpression: "attribute_not_exists(id) OR (#s <> :signed AND #s <> :pending)",
                  ExpressionAttributeNames: { "#s": "state" },
                  ExpressionAttributeValues: { ":signed": "signed", ":pending": "pending" },
                },
              },
              {
                Put: {
                  TableName: table,
                  Item: { ...lock, ...row },
                  ConditionExpression: "attribute_not_exists(id)",
                },
              },
              {
                Update: {
                  TableName: table,
                  Key: budget(day),
                  UpdateExpression: "SET #n=if_not_exists(#n,:zero)+:one, #ttl=:expires",
                  ConditionExpression: "attribute_not_exists(#n) OR #n < :limit",
                  ExpressionAttributeNames: { "#n": "total", "#ttl": "expires" },
                  ExpressionAttributeValues: {
                    ":zero": 0,
                    ":one": 1,
                    ":limit": limit,
                    ":expires": Math.floor(day / 1000) + 7 * 86400,
                  },
                },
              },
            ],
          }),
        );
      } catch (e) {
        if (
          e.name === "TransactionConflictException" ||
          (e.name === "TransactionCanceledException" &&
            e.CancellationReasons?.some((x) => x.Code === "TransactionConflict"))
        )
          throw new LookupError(429, "Another lookup is being submitted. Retry shortly.");
        if (conditional(e))
          throw new LookupError(429, "A lookup is already in flight or the daily budget has been used.");
        throw e;
      }
    },
    async update(row, state, hash) {
      const values = { ":from": row.state, ":next": state, ":envelope": row.envelope };
      if (hash) values[":hash"] = hash;
      const items = [
        {
          Update: {
            TableName: table,
            Key: record(row.profile, row.kid),
            ConditionExpression: "#s=:from AND envelope=:envelope",
            UpdateExpression: hash ? "SET #s=:next, #h=:hash" : "SET #s=:next",
            ExpressionAttributeNames: hash ? { "#s": "state", "#h": "hash" } : { "#s": "state" },
            ExpressionAttributeValues: values,
          },
        },
      ];
      if (row.state === "signed")
        items.push({
          Delete: {
            TableName: table,
            Key: lock,
            ConditionExpression: "envelope=:envelope",
            ExpressionAttributeValues: { ":envelope": row.envelope },
          },
        });
      try {
        await client.send(new TransactWriteCommand({ TransactItems: items }));
      } catch (e) {
        if (!conditional(e)) throw e;
      } // Another invocation reconciled the same envelope first.
    },
  };
}
