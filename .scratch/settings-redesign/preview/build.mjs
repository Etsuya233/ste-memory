// Static host for the real workbench with in-memory preview services.
import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createEsbuildOptions, PACKAGE_ROOT } from "../../../scripts/build-lib.ts";
import { compileLumaStyles } from "../../../scripts/luma-styles.ts";

const dir = fileURLToPath(new URL(".", import.meta.url));
const out = path.join(PACKAGE_ROOT, "node_modules/.cache/settings-comparison");
mkdirSync(out, { recursive: true });
const read = (name) => readFileSync(path.join(dir, name), "utf8");
await build({
 ...createEsbuildOptions(out,false),
 target:"es2022",entryPoints:{app:path.join(PACKAGE_ROOT,"docs/ui/frontend-preview.tsx")},
});
writeFileSync(path.join(out,"style.css"),compileLumaStyles(path.join(PACKAGE_ROOT,"src/frontend/theme.css")));
const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Memory · 设置</title><link rel="stylesheet" href="style.css">
<body style="margin:0;background:#d4d4d8"><div id="root"></div>
<script type="module" src="app.js"></script>
<script>
if (!location.search.includes("records")) {
 const observer = new MutationObserver(() => {
  const button = document.querySelector('[data-action="nav-settings"]');
  if (button) { observer.disconnect(); button.click(); }
 });
 observer.observe(document.body,{childList:true,subtree:true});
}
</script></body></html>`;
writeFileSync(path.join(out,"index.html"),html);
writeFileSync(path.join(out,"phone.html"),read("phone.html"));
