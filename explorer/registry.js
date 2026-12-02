import { createPublicClient, encodeAbiParameters, http, keccak256, parseAbi } from "viem";

export const registryAbi = parseAbi([
  "struct Observation { uint8 profile; string kid; uint64 observedAt; uint64 expiresAt; uint8 keyType; bytes publicKey; string agentId; uint8 directory; }",
  "struct Record { uint64 revision; address verifier; Observation observation; }",
  "function get(bytes32 id) view returns (Record)",
  "function isCurrent(bytes32 id) view returns (bool)",
  "function recordIds(uint256 index) view returns (bytes32)",
  "function recordCount() view returns (uint256)",
  "function maxAge() view returns (uint64)",
  "function allowedVerifier(address) view returns (bool)",
]);

export const pageSize = 10;
export const profileName = (profile) => (profile === 1 ? "Visa CLI" : "Visa Agent Directory");
export function keyId(profile, kid) {
  return keccak256(encodeAbiParameters([{ type: "uint8" }, { type: "string" }], [profile, kid]));
}

export function clientFor(chain) {
  return createPublicClient({ transport: http(chain.rpc, { timeout: 12000, retryCount: 1 }) });
}

export async function connect(chain) {
  if (!chain.registry) throw Error("Set a registry address for this network to read its observations.");
  const client = clientFor(chain);
  if ((await client.getChainId()) !== chain.chainId) throw Error("The RPC returned a different chain ID.");
  const block = await client.getBlock();
  const read = (functionName, args = []) =>
    client.readContract({
      address: chain.registry,
      abi: registryAbi,
      functionName,
      args,
      blockNumber: block.number,
    });
  const maxAge = await read("maxAge");
  async function record(id) {
    const [r, current] = await Promise.all([read("get", [id]), read("isCurrent", [id])]);
    if (r.revision === 0n) return null;
    const o = r.observation;
    const freshnessLimit = o.observedAt + maxAge;
    const validUntil = o.expiresAt !== 0n && o.expiresAt < freshnessLimit ? o.expiresAt : freshnessLimit;
    let status = "Current";
    if (!current) {
      if (!o.keyType) status = "Unlisted";
      else if (block.timestamp >= validUntil) status = "Expired";
      else if (!(await read("allowedVerifier", [r.verifier]))) status = "Verifier disabled";
      else status = "Not current";
    }
    return { ...r, id, current, status, validUntil };
  }
  async function page(index) {
    const count = await read("recordCount");
    const start = BigInt(index) * BigInt(pageSize);
    const length = Math.max(0, Math.min(pageSize, Number(count - start)));
    const rows = await Promise.all(
      Array.from({ length }, async (_, i) =>
        record(await read("recordIds", [count - 1n - start - BigInt(i)])),
      ),
    );
    return { count, rows };
  }
  async function forAgent(agentId, cancelled) {
    const matches = [];
    for (let i = 0; !cancelled(); i++) {
      const { count, rows } = await page(i);
      matches.push(...rows.filter((r) => r.observation.agentId === agentId));
      if (BigInt((i + 1) * pageSize) >= count) break;
    }
    return matches;
  }
  return { block, record, page, forAgent };
}
