import { readFile } from "node:fs/promises";
import { parseEther } from "viem";
import { connectSponsor } from "./chain.mjs";
import { createSponsor } from "./service.mjs";
import { openLedger } from "./sqlite.mjs";
import { lookupServer } from "./http.mjs";
import { preflight } from "./preflight.mjs";

const config = JSON.parse(await readFile(new URL("../deployments/testnet.json", import.meta.url)));
if (!process.env.SPONSOR_KEY_FILE || !process.env.SPONSOR_DB)
  throw Error(
    "Set SPONSOR_KEY_FILE to a dedicated testnet signer file and SPONSOR_DB to a persistent SQLite path.",
  );
const dailyLimit = Number(process.env.SPONSOR_DAILY_LIMIT ?? 20);
const maxFee = parseEther(process.env.SPONSOR_MAX_GEN ?? "0.05");
const relayBudget = parseEther(process.env.SPONSOR_RELAY_GEN ?? "0");
if (
  !Number.isSafeInteger(dailyLimit) ||
  dailyLimit < 1 ||
  maxFee <= 0n ||
  relayBudget < 0n ||
  relayBudget >= maxFee
)
  throw Error("Invalid sponsor budget.");
const secret = (await readFile(process.env.SPONSOR_KEY_FILE, "utf8")).trim();
const chain = await connectSponsor(config, secret, relayBudget);
const db = openLedger(process.env.SPONSOR_DB, chain.identity);
const service = createSponsor({ ledger: db, chain, checkVisa: preflight, dailyLimit, maxFee });
let recovering = false;
async function recover() {
  if (recovering) return;
  recovering = true;
  try {
    await service.recover();
  } catch (error) {
    console.error("Envelope recovery will retry:", error.shortMessage || error.name);
  } finally {
    recovering = false;
  }
}
await recover();
setInterval(recover, 15000).unref();
const server = lookupServer(service);
const host = process.env.SPONSOR_HOST || "127.0.0.1";
server.listen(Number(process.env.PORT || 4180), host, () => {
  console.log(
    `Lookup sponsor listening on ${host}:${server.address().port} (${dailyLimit} lookups per UTC day).`,
  );
});
