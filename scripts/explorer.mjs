import { build, context } from "esbuild";
import { copyFile, cp, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const out = process.env.REGISTRY_EXPLORER_OUT || "dist";
await mkdir(out, { recursive: true });
await Promise.all([
  cp("explorer/brand", join(out, "brand"), { recursive: true }),
  copyFile("explorer/agent.md", join(out, "agent.md")),
  copyFile("explorer/index.html", join(out, "index.html")),
  copyFile("explorer/how-it-works.html", join(out, "how-it-works.html")),
  copyFile("explorer/style.css", join(out, "style.css")),
  copyFile(process.env.REGISTRY_DEPLOYMENTS || "deployments/testnet.json", join(out, "deployments.json")),
]);
await build({
  entryPoints: ["examples/agent.mjs"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  outfile: join(out, "agent.mjs"),
});
const options = {
  entryPoints: ["explorer/app.js"],
  bundle: true,
  minify: true,
  format: "esm",
  outfile: join(out, "app.js"),
};
if (process.argv.includes("--serve")) {
  const ctx = await context(options);
  await ctx.watch();
  const { port } = await ctx.serve({
    servedir: out,
    host: "127.0.0.1",
    port: Number(process.env.PORT || 4173),
  });
  console.log("Registry explorer listening on http://127.0.0.1:" + port);
} else {
  await build(options);
}
