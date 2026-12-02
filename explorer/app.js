import { isAddress, zeroAddress } from "viem";
import { connect, keyId, pageSize, profileName } from "./registry.js";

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
const chainConfig = () => ({ ...chain(), registry: localStorage.getItem(storageKey()) || chain().registry });
for (const option of el("chain").options) option.textContent = config[option.value].name;

function showRecord(record) {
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
    ["Profile", profileName(o.profile)],
    ["Visa CLI agent ID", o.agentId || "Unavailable"],
    ["Directory", ["Unspecified", "Visa production", "Visa sandbox"][o.directory]],
    ["Key type", ["Unlisted", "Ed25519", "P-256"][o.keyType]],
    ["Public key", o.keyType ? o.publicKey : "—"],
    ["Observed", stamp(o.observedAt)],
    ["Published expiry", o.expiresAt ? stamp(o.expiresAt) : "Unspecified"],
    ["Freshness limit", stamp(record.validUntil)],
    ["Verifier", record.verifier],
    ["Revision", String(record.revision)],
    ["Record ID", record.id],
  ])
    dl.append(node("dt", label), node("dd", value));
  box.replaceChildren(dl);
}
async function refresh() {
  const ticket = ++version;
  ++detailVersion;
  snapshot = null;
  const c = chainConfig();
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
    for (const record of result.rows) {
      const row = document.createElement("tr"),
        key = node("button", record.observation.kid);
      key.type = "button";
      key.onclick = () => {
        ++detailVersion;
        showRecord(record);
      };
      const cell = document.createElement("td");
      cell.append(key);
      if (record.observation.agentId) cell.append(node("small", record.observation.agentId));
      row.append(
        cell,
        node("td", profileName(record.observation.profile)),
        node("td", record.status),
        node("td", String(record.revision)),
      );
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
el("profile").onchange = () => {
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
    if (el("profile").value === "agent") {
      set("detail", "Searching observations on this chain…");
      const rows = await s.forAgent(query, () => ticket !== detailVersion);
      if (ticket !== detailVersion) return;
      if (!rows.length) {
        set("detail", "No stored observation names this agent on this chain.");
        return;
      }
      if (rows.length === 1) {
        showRecord(rows[0]);
        return;
      }
      set("detail", "Choose a key for this agent.");
      for (const row of rows) {
        const button = node("button", row.observation.kid + " · " + row.status);
        button.onclick = () => showRecord(row);
        el("detail").append(button);
      }
      return;
    }
    const r = await s.record(keyId(Number(el("profile").value), query));
    if (ticket === detailVersion) showRecord(r);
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
set("faucet-address", config.faucet || "Awaiting deployment");
set("faucet-status", config.faucet ? config.base.name : "Unconfigured");
await refresh();
