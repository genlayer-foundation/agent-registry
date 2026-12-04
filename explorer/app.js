import { formatEther, isAddress, parseAbi, zeroAddress } from "viem";
import { clientFor, connect, keyId, pageSize, parseTokenId, verifiedWithVisa } from "./registry.js";

const el = (id) => document.getElementById(id);
const set = (id, value) => {
  el(id).textContent = value;
};
const stamp = (n) => new Date(Number(n) * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
const node = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
// Taskmarket's documented demo attribution applies only to this exact public key.
const taskmarketExample = {
  kid: "1e282118-4f32-43dc-bd55-2bc1e3cd6ed4",
  key: "0x88440a074dc05ab9d59b2edc3c155b4534b24a5fa25aca37dd5f37fd5dc03c860932bdf432e8d79fdfebb82b8059573be54f2a11c19a435a4f4a83af54990b93",
  profileUrl: "https://taskmarket.dev/agents/0x380a311e7fEA3fCc8BdF07E624D0C3C360f739Ea",
  baseReceipt: "https://sepolia.basescan.org/tx/0x2532e6cd765ff74d4ebfe688fa57636a4b28e34582735abf7afcc6b627c4a6e2",
  sourceReceipt: "https://scan.testnet-chain.genlayer.com/tx/0x689a910d90b88cb246d5b467b4a502e0b225c712b36023a2c2a0939f5436d973",
};
function isTaskmarketExample(o) {
  return o.profile === 2 && o.directory === 1 && o.kid === taskmarketExample.kid && o.publicKey === taskmarketExample.key;
}
const config = await fetch("./deployments.json")
  .then((r) => {
    if (!r.ok) throw Error("Deployment settings could not be loaded.");
    return r.json();
  })
  .catch((e) => {
    set("status", e.message);
    throw e;
  });
let page = 0,
  version = 0,
  detailVersion = 0,
  snapshot;
const chain = () => config[el("chain").value];
const storageKey = () => "visa-registry:" + chain().chainId + ":" + chain().rpc;
const chainConfig = () => {
  const c = chain(),
    registry = localStorage.getItem(storageKey()) || c.registry;
  const matches = registry?.toLowerCase() === c.registry?.toLowerCase();
  return { ...c, registry, ...(matches ? {} : { identityLinks: null, issuerClaims: null, cardFaucet: null }) };
};
for (const option of el("chain").options) option.textContent = config[option.value].name;

const params = new URLSearchParams(location.search);
if (params.get("chain") === "source") el("chain").value = "source";
else if (config.base.identityLinks || params.get("chain") === "base") el("chain").value = "base";
if (config.sponsorUrl) {
  const example = el("sponsor-status");
  example.href = new URL("/v1/lookups/tap/1e282118-4f32-43dc-bd55-2bc1e3cd6ed4", config.sponsorUrl);
  example.hidden = false;
}
el("copy-prompt").onclick = async () => {
  const guide = new URL("./agent.md", location.href);
  const prompt =
    "Follow " +
    guide.href +
    " to request a free lookup of your own Visa key with the bundled sponsor command. Use cli for Visa CLI, tap for a production directory key (including Taskmarket), or sandbox for a sandbox key. Wait for Base Sepolia, then sign locally and claim bridged test GEN for your test wallet. Use relay-claim so GenLayer pays the Base gas. ERC-8004 linking is optional. Return the Base registry link, payout transaction and amount. If blocked, report the step and public error. Keep signing keys private.";
  try {
    await navigator.clipboard.writeText(prompt);
    set("copy-status", "Copied");
  } catch {
    set("copy-status", prompt);
  }
};

function showIdentity(dl, link, record) {
  const cliCard = verifiedWithVisa(link, record);
  const issuerCard = Boolean(link.current && record?.evidence.issuerClaims.length);
  dl.append(node("dt", "ERC-8004 token ID"), node("dd", String(link.tokenId)));
  dl.append(node("dt", "Visa identity link"), node("dd", link.current ? "Current" : "Inactive"));
  dl.append(node("dt", "Verified with Visa CLI"), node("dd", cliCard ? "Yes" : "No"));
  dl.append(node("dt", "Card-tier evidence for this identity"), node("dd",
    cliCard ? "Production Visa CLI listing" : issuerCard ? "Trusted issuer card check" : "None current"));
  dl.append(node("dt", "Owner at linking"), node("dd", link.owner));
  dl.append(node("dt", "ERC-8004 registry"), node("dd", chain().identityRegistry));
  if (chain().chainId === 84532 && chain().scan) {
    const a = node("a", "View on 8004scan");
    a.href = "https://testnet.8004scan.io/agents/base-sepolia/" + link.tokenId;
    const value = document.createElement("dd");
    value.append(a);
    dl.append(node("dt", "ERC-8004 explorer"), value);
  }
}

function issuerLookup(session, record, ticket) {
  const form = document.createElement("form");
  form.className = "issuer-lookup";
  const input = document.createElement("input");
  input.id = "issuer-address";
  input.placeholder = "0x…";
  input.autocomplete = "off";
  input.spellcheck = false;
  const label = node("label", "Check a card attestation by issuer address");
  label.htmlFor = input.id;
  const button = node("button", "Check issuer");
  button.type = "submit";
  button.className = "secondary";
  const output = document.createElement("output");
  let request = 0;
  input.oninput = () => { ++request; output.replaceChildren(); };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const serial = ++request;
    const issuer = input.value.trim();
    if (!isAddress(issuer) || issuer.toLowerCase() === zeroAddress) {
      output.textContent = "Enter a valid nonzero issuer address.";
      return;
    }
    output.textContent = "Reading this issuer’s attestation…";
    try {
      const claim = await session.issuerStatus(issuer, record.id);
      if (ticket !== detailVersion || serial !== request) return;
      const expiresAt = BigInt(claim.expiresAt);
      const lines = [
        claim.current ? "Current card attestation" : expiresAt ? "Inactive card attestation" : "No card attestation recorded",
        claim.trusted ? "Faucet trusts this issuer." : "Issuer is outside the faucet’s trust list.",
      ];
      if (expiresAt) {
        lines.push("Subject · " + claim.subject, "Expiry · " + (expiresAt < 8640000000000n ? stamp(expiresAt) : String(expiresAt)));
      }
      output.replaceChildren(...lines.map((text) => node("span", text)));
    } catch (error) {
      if (ticket === detailVersion && serial === request) output.textContent = error.shortMessage || error.message;
    }
  };
  form.append(label, input, button, output);
  return form;
}

async function showRecord(record, session, ticket, knownLink) {
  const box = el("detail");
  if (!record) {
    box.textContent = "No observation for this key and profile on this chain.";
    return;
  }
  const o = record.observation;
  const dl = document.createElement("dl");
  for (const [label, value] of [
    ["Status", record.status],
    ["Key ID", o.kid],
    ["Listing evidence", record.evidence.label],
    ["Listing authority", record.evidence.authority],
    ["Faucet evidence", record.evidence.faucetTiers.map((tier) =>
      tier === "card" ? "Card check" : "Directory listing").join(" and ") || "No current qualifying evidence"],
    ...(o.agentId ? [["Visa CLI agent ID", o.agentId]] : []),
    ["Directory environment", ["Unspecified", "Production", "Sandbox"][o.directory]],
    ["Key type", ["Unlisted", "Ed25519", "P-256"][o.keyType]],
    ["Agent signing key", o.keyType ? o.publicKey : "—"],
    ["Observed", stamp(o.observedAt)],
    ["Published expiry", o.expiresAt ? stamp(o.expiresAt) : "Unspecified"],
    ...(record.maxAge ? [["Validity limit", stamp(record.validUntil)]] : []),
    ["GenLayer verifier", record.verifier],
    ["Revision", String(record.revision)],
    ["Record ID", record.id],
  ])
    dl.append(node("dt", label), node("dd", value));
  if (isTaskmarketExample(o)) {
    const example = node("a", "AmberBloomRover on Taskmarket");
    example.href = taskmarketExample.profileUrl;
    const provider = document.createElement("dd");
    provider.append(example, " · documented card enrollment for this demo key");
    dl.append(node("dt", "Onboarding provider"), provider);
    const baseReceipt = node("a", "1 bridged GEN on Base Sepolia");
    baseReceipt.href = taskmarketExample.baseReceipt;
    const sourceReceipt = node("a", "1 native GEN on GenLayer");
    sourceReceipt.href = taskmarketExample.sourceReceipt;
    const payout = document.createElement("dd");
    payout.append(sourceReceipt, " · ", baseReceipt);
    dl.append(node("dt", "Example payouts"), payout);
  } else if (o.keyType) {
    const onboarding = o.profile === 1 ? "Visa CLI" : "Unspecified by the directory";
    dl.append(node("dt", "Onboarding provider"), node("dd", onboarding));
  }
  if (o.profile === 2 && o.directory === 1 && o.keyType) {
    const claims = record.evidence.issuerClaims;
    if (!claims.length) dl.append(node("dt", "Trusted card attestation"), node("dd",
      chainConfig().cardFaucet && chainConfig().issuerClaims ? "None current on this chain" : "No issuer registry configured"));
    for (const claim of claims) {
      dl.append(node("dt", "Card-check issuer"), node("dd", claim.issuer));
      dl.append(node("dt", "Attestation subject"), node("dd", claim.subject));
      const expiry = BigInt(claim.expiresAt);
      dl.append(node("dt", "Attestation expiry"), node("dd", expiry > 0n && expiry < 8640000000000n ? stamp(expiry) : String(expiry)));
    }
  }
  const challengeGuide = node("a", "How to challenge this listing");
  challengeGuide.href = "./how-it-works.html#challenges";
  box.replaceChildren(dl, challengeGuide);
  if (o.profile === 2 && chainConfig().cardFaucet && chainConfig().issuerClaims)
    box.append(issuerLookup(session, record, ticket));
  if (!chainConfig().identityLinks) return;
  try {
    const link = knownLink ?? (await session.identityForRecord(record));
    if (ticket !== detailVersion) return;
    if (link) showIdentity(dl, link, record);
    else dl.append(node("dt", "ERC-8004 identity"), node("dd", "No link"));
  } catch {
    if (ticket === detailVersion) dl.append(node("dt", "ERC-8004 identity"), node("dd", "Read failed"));
  }
}
async function refresh() {
  const ticket = ++version;
  ++detailVersion;
  snapshot = null;
  const c = chainConfig();
  el("identity-column").hidden = !c.identityLinks;
  el("identity-option").disabled = !c.identityLinks;
  if (!c.identityLinks && el("profile").value === "identity") {
    el("profile").value = "1";
    el("profile").onchange();
  }
  set(
    "identity-availability",
    c.identityLinks
      ? ""
      : c.identityRegistry
        ? "ERC-8004 links are unavailable for this Visa registry."
        : "ERC-8004 identity registry awaiting deployment on this network.",
  );
  el("records").replaceChildren();
  el("detail").textContent = "Select a record or look up a key.";
  el("prev").disabled = el("next").disabled = true;
  set("page", "—");
  set("count", "—");
  set("block", "—");
  el("address").value = c.registry || "";
  const link = el("registry-link");
  link.textContent = c.registry || "No registry configured";
  link.removeAttribute("href");
  if (c.scan && c.registry) link.href = c.scan + "/address/" + c.registry;
  set("list-message", c.registry ? "Reading registry…" : "Set a registry address to load this list.");
  set("status", c.registry ? "Connecting…" : "Awaiting deployment");
  if (!c.registry) return;
  try {
    const s = await connect(c);
    const result = await s.page(page);
    if (ticket !== version) return;
    snapshot = s;
    set("block", String(s.block.number));
    set("count", String(result.count));
    set("status", "Connected");
    set("list-message", result.count ? "" : "This registry has no observations yet.");
    const pages = Math.ceil(Number(result.count) / pageSize);
    set("page", pages ? page + 1 + " / " + pages : "0 / 0");
    el("prev").disabled = page === 0;
    el("next").disabled = page + 1 >= pages;
    const headings = el("records").closest("table").tHead.rows[0].cells;
    const labels = Array.from(headings).filter((heading) => !heading.hidden).map((heading) => heading.textContent);
    for (const record of result.rows) {
      const row = document.createElement("tr"),
        key = node("button", record.observation.kid);
      key.type = "button";
      key.onclick = () => {
        showRecord(record, s, ++detailVersion);
      };
      const cell = document.createElement("td");
      cell.append(key);
      if (record.observation.agentId) cell.append(node("small", record.observation.agentId));
      const { expiresAt, keyType } = record.observation;
      const expiry = node("td", keyType ? "None published" : "—");
      if (expiresAt) {
        const iso = new Date(Number(expiresAt) * 1000).toISOString();
        const time = node("time", iso.slice(0, 10));
        time.dateTime = iso;
        time.title = stamp(expiresAt);
        time.setAttribute("aria-label", time.title);
        time.append(node("small", iso.slice(11, 19)));
        expiry.replaceChildren(time);
      }
      const evidence = node("td", record.evidence.label);
      evidence.className = "record-evidence";
      if (isTaskmarketExample(record.observation)) evidence.append(node("small", "Taskmarket example"));
      if (record.evidence.issuerClaims.length) evidence.append(node("small", "Trusted card attestation"));
      const status = node("span", record.status);
      status.className = "record-status";
      status.dataset.current = String(record.current);
      const statusCell = document.createElement("td");
      statusCell.append(status);
      row.append(
        cell,
        evidence,
        statusCell,
        expiry,
        node("td", String(record.revision)),
      );
      if (c.identityLinks) {
        const cell = node("td", "—");
        row.insertBefore(cell, row.lastElementChild);
        if (record.observation.profile === 2 || record.observation.agentId)
          s.identityForRecord(record)
            .then((link) => {
              if (ticket !== version || !link) return;
              const button = node("button", "#" + link.tokenId + (link.current ? "" : " · Inactive"));
              button.type = "button";
              button.onclick = () => openIdentity(s, link.tokenId, ++detailVersion);
              cell.replaceChildren(button);
            })
            .catch(() => {
              cell.textContent = "Read failed";
            });
      }
      Array.from(row.cells).forEach((item, index) => { item.dataset.label = labels[index]; });
      el("records").append(row);
    }
  } catch (error) {
    if (ticket !== version) return;
    set("status", "Read failed");
    set("list-message", error.shortMessage || error.message);
  }
}
el("chain").onchange = () => {
  page = 0;
  refresh();
};
el("refresh").onclick = refresh;
el("prev").onclick = () => {
  page--;
  refresh();
};
el("next").onclick = () => {
  page++;
  refresh();
};
async function openIdentity(s, tokenId, ticket) {
  try {
    const link = await s.identity(tokenId);
    if (ticket !== detailVersion) return;
    if (!link) return set("detail", "No Visa link for ERC-8004 token #" + tokenId + " on this network.");
    if (!link.current) {
      const dl = document.createElement("dl");
      showIdentity(dl, link);
      dl.append(node("dt", "Visa record ID"), node("dd", link.recordId));
      el("detail").replaceChildren(dl);
      return;
    }
    const record = await s.record(link.recordId);
    if (ticket === detailVersion) await showRecord(record, s, ticket, link);
  } catch (error) {
    if (ticket === detailVersion) set("detail", error.shortMessage || error.message);
  }
}
el("profile").onchange = () => {
  if (el("profile").value === "identity") {
    set("lookup-label", "ERC-8004 token ID");
    el("kid").placeholder = "Decimal token ID";
    return;
  }
  const agent = el("profile").value === "agent";
  set("lookup-label", agent ? "Visa CLI agent ID" : "Key ID");
  el("kid").placeholder = agent ? "Exact agent ID" : "Directory UUID or JWK thumbprint";
};
el("lookup").onsubmit = async (e) => {
  e.preventDefault();
  const ticket = ++detailVersion;
  try {
    const s = snapshot || (await connect(chainConfig()));
    const query = el("kid").value.trim();
    if (ticket !== detailVersion) return;
    if (el("profile").value === "identity") return await openIdentity(s, parseTokenId(query), ticket);
    if (el("profile").value === "agent") {
      set("detail", "Searching observations on this chain…");
      const rows = await s.forAgent(query, () => ticket !== detailVersion);
      if (ticket !== detailVersion) return;
      if (!rows.length) {
        set("detail", "No stored observation names this agent on this chain.");
        return;
      }
      if (rows.length === 1) {
        showRecord(rows[0], s, ticket);
        return;
      }
      set("detail", "Choose a key for this agent.");
      for (const row of rows) {
        const button = node("button", row.observation.kid + " · " + row.status);
        button.onclick = () => showRecord(row, s, ++detailVersion);
        el("detail").append(button);
      }
      return;
    }
    const r = await s.record(keyId(Number(el("profile").value), query));
    if (ticket === detailVersion) showRecord(r, s, ticket);
  } catch (error) {
    if (ticket === detailVersion) set("detail", error.shortMessage || error.message);
  }
};
el("settings").onsubmit = (e) => {
  e.preventDefault();
  const address = el("address").value.trim();
  if (!isAddress(address) || address.toLowerCase() === zeroAddress) {
    set("status", "Enter a valid nonzero EVM registry address.");
    return;
  }
  localStorage.setItem(storageKey(), address);
  page = 0;
  refresh();
};
el("reset-address").onclick = () => {
  localStorage.removeItem(storageKey());
  page = 0;
  refresh();
};
const dripAbi = parseAbi(["function drip() view returns (uint256)"]);
let faucetVersion = 0;
async function showFaucet() {
  const ticket = ++faucetVersion;
  const name = el("payout-network").value;
  const source = name === "source";
  const pools = source ? config.source : config;
  const rates = [
    { id: "directory-rate", label: "Visa Agent Directory", address: pools.directoryFaucet },
    { id: "verified-rate", label: "Card-checked agent", address: pools.faucet },
  ];
  for (const { id, label } of rates) set(id, label);
  set("faucet-address", pools.faucet || "Awaiting deployment");
  set("directory-faucet-address", pools.directoryFaucet || "Awaiting deployment");
  set("faucet-status", pools.faucet ? (source ? "Test GEN pays for GenLayer transactions." : "The recipient gets bridged GEN. GenLayer’s public relay can submit the signed claim and pay Base gas.") : "Awaiting deployment");
  const agentLink = new URL(location.pathname, location.origin);
  agentLink.search = new URLSearchParams({ chain: name, profile: "tap", kid: taskmarketExample.kid });
  agentLink.hash = "lookup";
  el("faucet-example").hidden = !config[name].scan;
  el("example-agent").href = agentLink.href;
  el("example-claim").href = source ? taskmarketExample.sourceReceipt : taskmarketExample.baseReceipt;
  const client = clientFor(config[name]);
  await Promise.all(rates.filter(({ address }) => address).map(async ({ id, label, address }) => {
    try {
      const amount = await client.readContract({ address, abi: dripAbi, functionName: "drip" });
      if (ticket === faucetVersion)
        set(id, label + " · " + formatEther(amount) + (source ? " test GEN" : " bridged test GEN"));
    } catch {
      if (ticket === faucetVersion) set(id, label + " · Amount unavailable");
    }
  }));
}
el("payout-network").onchange = showFaucet;
showFaucet();
await refresh();
if ((params.has("token") || params.get("search") === "identity") && chainConfig().identityLinks) {
  el("profile").value = "identity";
  el("profile").onchange();
  if (params.has("token")) {
    el("kid").value = params.get("token");
    el("lookup").requestSubmit();
  }
} else if (["cli", "tap", "sandbox"].includes(params.get("profile")) && params.get("kid")?.length <= 128) {
  el("profile").value = { cli: "1", tap: "2", sandbox: "3" }[params.get("profile")];
  el("profile").onchange();
  el("kid").value = params.get("kid");
  el("lookup").requestSubmit();
}
