import { isAddress, zeroAddress } from "viem";
import { connect, keyId, pageSize, parseTokenId, profileName, verifiedWithVisa } from "./registry.js";

const el = (id) => document.getElementById(id);
const set = (id, value) => {
  el(id).textContent = value;
};
const stamp = (n) => new Date(Number(n) * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
const node = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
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
  return { ...c, registry, identityLinks: matches ? c.identityLinks : null };
};
for (const option of el("chain").options) option.textContent = config[option.value].name;

const params = new URLSearchParams(location.search);
if (params.get("chain") === "source") el("chain").value = "source";
else if (config.base.identityLinks || params.get("chain") === "base") el("chain").value = "base";
el("copy-prompt").onclick = async () => {
  const guide = new URL("./agent.md", location.href);
  const prompt =
    "Follow " +
    guide.href +
    " to look up your signing key on GenLayer Testnet. Use the lookup source that issued it: Visa CLI, the Visa Agent Directory, or its sandbox. Sign a faucet claim for your test wallet. Use native test GEN on GenLayer unless another payout network was requested. If your key is listed in production, link your existing ERC-8004 identity or register one if needed. Return the public record and transaction links. Use testnet funds only.";
  try {
    await navigator.clipboard.writeText(prompt);
    set("copy-status", "Copied");
  } catch {
    set("copy-status", prompt);
  }
};

function showIdentity(dl, link, record) {
  dl.append(node("dt", "ERC-8004 token ID"), node("dd", String(link.tokenId)));
  dl.append(node("dt", "Visa identity link"), node("dd", link.current ? "Current" : "Inactive"));
  dl.append(node("dt", "Verified with Visa"), node("dd", verifiedWithVisa(link, record) ? "Yes · Visa CLI" : "No current card-verified link"));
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
    ["Lookup source", profileName(o.profile)],
    ...(o.agentId ? [["Visa CLI agent ID", o.agentId]] : []),
    ["Directory environment", ["Unspecified", "Production", "Sandbox"][o.directory]],
    ["Key type", ["Unlisted", "Ed25519", "P-256"][o.keyType]],
    ["Public key", o.keyType ? o.publicKey : "—"],
    ["Observed", stamp(o.observedAt)],
    ["Published expiry", o.expiresAt ? stamp(o.expiresAt) : "Unspecified"],
    ...(record.maxAge ? [["Validity limit", stamp(record.validUntil)]] : []),
    ["Verifier", record.verifier],
    ["Revision", String(record.revision)],
    ["Record ID", record.id],
  ])
    dl.append(node("dt", label), node("dd", value));
  const challengeGuide = node("a", "How to challenge this listing");
  challengeGuide.href = "./how-it-works.html#challenges";
  box.replaceChildren(dl, challengeGuide);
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
      row.append(
        cell,
        node("td", profileName(record.observation.profile)),
        node("td", record.status),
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
function showFaucet() {
  const name = el("payout-network").value;
  const source = name === "source";
  const pools = source ? config.source : config;
  set("directory-rate", "Visa Agent Directory · " + (source ? "0.01 test GEN" : "0.01 bridged test GEN"));
  set("verified-rate", "Verified with Visa · " + (source ? "0.1 test GEN" : "0.1 bridged test GEN"));
  set("faucet-address", pools.faucet || "Awaiting deployment");
  set("directory-faucet-address", pools.directoryFaucet || "Awaiting deployment");
  set("faucet-status", pools.faucet ? (source ? "Test GEN pays for GenLayer transactions." : "The recipient gets bridged GEN. The submitting wallet pays Base gas in test ETH.") : "Awaiting deployment");
  const example = config.sandboxExample;
  const claim = example?.transactions?.[name];
  el("faucet-example").hidden = !claim;
  if (claim) {
    const agent = new URL(location.pathname, location.origin);
    agent.search = new URLSearchParams({ chain: name, profile: "sandbox", kid: example.kid });
    agent.hash = "directory";
    el("example-agent").href = agent.href;
    el("example-claim").href = config[name].scan + "/tx/" + claim;
  }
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
