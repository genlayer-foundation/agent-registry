import {
  createPublicClient,
  encodeAbiParameters,
  getAddress,
  http,
  keccak256,
  maxUint256,
  parseAbi,
  stringToHex,
  zeroAddress,
} from "viem";

export const observationStruct = "struct Observation { uint8 profile; string kid; uint64 observedAt; uint64 expiresAt; uint8 keyType; bytes publicKey; string agentId; uint8 directory; }";
export const registryAbi = parseAbi([
  observationStruct,
  "struct Record { uint64 revision; address verifier; Observation observation; }",
  "function get(bytes32 id) view returns (Record)",
  "function isCurrent(bytes32 id) view returns (bool)",
  "function recordIds(uint256 index) view returns (bytes32)",
  "function recordCount() view returns (uint256)",
  "function maxAge() view returns (uint64)",
  "function allowedVerifier(address) view returns (bool)",
]);

export const identityAbi = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function register() returns (uint256)",
  "function transferFrom(address from,address to,uint256 tokenId)",
  "event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)",
]);
export const linksAbi = parseAbi([
  "function identityRegistry() view returns (address)",
  "function registry() view returns (address)",
  "function sequence(uint256 tokenId) view returns (uint256)",
  "function tokenFor(bytes32 agentHash) view returns (bool,uint256)",
  "struct Link { address owner; bytes32 agentHash; bytes32 recordId; bytes32 keyHash; }",
  "function resolve(uint256 tokenId) view returns (Link,bool)",
]);
export function parseTokenId(input) {
  if (!/^[0-9]{1,78}$/.test(input) || BigInt(input) > maxUint256)
    throw Error("Enter a decimal ERC-8004 token ID.");
  return BigInt(input);
}

export const cardVerifiedType = keccak256(stringToHex("CARD_VERIFIED"));
const issuerAbi = parseAbi([
  "function registry() view returns (address)",
  "function issuerClaims() view returns (address)",
  "function trustedIssuers() view returns (address[])",
  "function resolve(address,bytes32,bytes32) view returns ((bytes32 keyHash,bytes32 subject,uint64 expiresAt),bool)",
]);
const evidenceLabels = {
  unlisted: "Unlisted",
  visa_cli_card: "Verified with Visa",
  visa_cli_listing: "Visa CLI listing",
  production_directory_key: "Production directory key",
  sandbox_directory_key: "Sandbox directory key",
  unknown: "Unknown source",
};

function evidenceFor(observation) {
  let kind = "unknown";
  if (!observation.keyType) kind = "unlisted";
  else if (observation.profile === 1)
    kind = observation.directory === 1 ? "visa_cli_card" : "visa_cli_listing";
  else if (observation.profile === 2 && observation.directory === 1) kind = "production_directory_key";
  else if (observation.profile === 3 && observation.directory === 2) kind = "sandbox_directory_key";
  return { kind, label: evidenceLabels[kind], authority: profileName(observation.profile), issuerClaims: [] };
}

export const pageSize = 10;
export function verifiedWithVisa(link, record) {
  return Boolean(link?.current && record?.current && record.observation.profile === 1 && record.observation.directory === 1);
}
export const profileName = (profile) =>
  ({
    1: "Visa CLI registry",
    2: "Visa Agent Directory",
    3: "Visa Agent Directory sandbox",
  })[profile] || "Unknown";
export function keyId(profile, kid) {
  return keccak256(encodeAbiParameters([{ type: "uint8" }, { type: "string" }], [profile, kid]));
}

export function clientFor(chain, batch) {
  return createPublicClient({ batch, transport: http(chain.rpc, { timeout: 12000, retryCount: 3, retryDelay: 1000 }) });
}

export async function connect(chain) {
  if (!chain.registry) throw Error("Set a registry address for this network to read its observations.");
  // Read each group of directory rows in one eth_call, even on chains without a Multicall3 deployment.
  const client = clientFor(chain, { multicall: { deployless: true } });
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
  const issuerRead = (address, functionName, args = []) =>
    client.readContract({
      address,
      abi: issuerAbi,
      functionName,
      args,
      blockNumber: block.number,
    });
  let trusted;
  function trustedIssuers() {
    if (!chain.issuerClaims || !chain.cardFaucet) return Promise.resolve([]);
    trusted ??= Promise.all([
      issuerRead(chain.issuerClaims, "registry"),
      issuerRead(chain.cardFaucet, "issuerClaims"),
      issuerRead(chain.cardFaucet, "trustedIssuers"),
    ]).then(([registry, claims, issuers]) => {
      if (registry !== getAddress(chain.registry) || claims !== getAddress(chain.issuerClaims))
        throw Error("Issuer contracts use a different registry");
      return issuers;
    });
    return trusted;
  }
  async function issuerStatus(issuer, id, type = cardVerifiedType) {
    if (!chain.issuerClaims || !chain.cardFaucet) throw Error("Issuer contracts unavailable on this network");
    const [[a, current], list] = await Promise.all([
      issuerRead(chain.issuerClaims, "resolve", [issuer, id, type]),
      trustedIssuers(),
    ]);
    return {
      issuer: getAddress(issuer),
      claimType: type,
      ...a,
      current,
      trusted: list.includes(getAddress(issuer)),
    };
  }
  async function record(id) {
    const [r, current] = await Promise.all([read("get", [id]), read("isCurrent", [id])]);
    if (r.revision === 0n) return null;
    const o = r.observation;
    const ageLimit = maxAge === 0n ? 0n : o.observedAt + maxAge;
    const validUntil = ageLimit && (!o.expiresAt || ageLimit < o.expiresAt) ? ageLimit : o.expiresAt;
    let status = "Current";
    if (!current) {
      if (!o.keyType) status = "Unlisted";
      else if (validUntil && block.timestamp >= validUntil) status = "Expired";
      else if (!(await read("allowedVerifier", [r.verifier]))) status = "Verifier disabled";
      else status = "Not current";
    }
    const evidence = evidenceFor(o);
    if (current && o.profile === 2 && o.directory === 1) {
      const statements = await Promise.all(
        (await trustedIssuers()).map((issuer) => issuerStatus(issuer, id)),
      );
      evidence.issuerClaims = statements.filter((s) => s.current);
    }
    evidence.faucetTiers = [];
    if (current && ["production_directory_key", "sandbox_directory_key"].includes(evidence.kind))
      evidence.faucetTiers.push("directory");
    if (current && (evidence.kind === "visa_cli_card" || evidence.issuerClaims.length > 0))
      evidence.faucetTiers.push("card");
    return { ...r, id, current, status, validUntil, maxAge, evidence };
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
  const readLink = (functionName, args = []) =>
    client.readContract({
      address: chain.identityLinks,
      abi: linksAbi,
      functionName,
      args,
      blockNumber: block.number,
    });
  let identityConfig;
  function checkIdentityConfig() {
    if (!chain.identityLinks || !chain.identityRegistry)
      throw Error("ERC-8004 links are unavailable on this network.");
    identityConfig ??= Promise.all([readLink("registry"), readLink("identityRegistry")]).then(
      ([visa, identities]) => {
        if (visa !== getAddress(chain.registry) || identities !== getAddress(chain.identityRegistry))
          throw Error("Identity links use different registries on this network.");
      },
    );
    return identityConfig;
  }
  async function identity(tokenId) {
    await checkIdentityConfig();
    const [l, current] = await readLink("resolve", [tokenId]);
    return l.owner === zeroAddress ? null : { ...l, current, tokenId };
  }
  async function identityForRecord(r) {
    return r.observation.profile === 2 ? identityForSubject(r.id) : identityForAgent(r.observation.agentId);
  }
  async function identityForAgent(agentId) {
    return agentId ? identityForSubject(keccak256(stringToHex(agentId))) : null;
  }
  async function identityForSubject(hash) {
    await checkIdentityConfig();
    const [exists, tokenId] = await readLink("tokenFor", [hash]);
    return exists ? identity(tokenId) : null;
  }
  return { block, record, page, forAgent, issuerStatus, identity, identityForAgent, identityForRecord };
}
