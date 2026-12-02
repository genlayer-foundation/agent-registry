import { build, context } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
process.chdir(fileURLToPath(new URL("../", import.meta.url)));
await mkdir("dist", { recursive: true });
await Promise.all([
  copyFile("explorer/index.html", "dist/index.html"),
  copyFile("explorer/style.css", "dist/style.css"),
  copyFile(process.env.REGISTRY_DEPLOYMENTS || "deployments/testnet.json", "dist/deployments.json"),
]);
const options = {
  entryPoints: ["explorer/app.js"],
  bundle: true,
  minify: true,
  format: "esm",
  outfile: "dist/app.js",
};
if (process.argv.includes("--serve")) {
  const ctx = await context(options);
  await ctx.watch();
  const { port } = await ctx.serve({
    servedir: "dist",
    host: "127.0.0.1",
    port: Number(process.env.PORT || 4173),
  });
  console.log("Registry explorer listening on http://127.0.0.1:" + port);
} else {
  await build(options);
}
