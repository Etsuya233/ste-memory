import "./build.mjs";
import {execFileSync} from "node:child_process";
import { build } from "esbuild";
import { writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createEsbuildOptions, PACKAGE_ROOT } from "../../../scripts/build-lib.ts";
import { compileLumaStyles } from "../../../scripts/luma-styles.ts";
const dir = fileURLToPath(new URL(".", import.meta.url));
const out = path.join(PACKAGE_ROOT, "node_modules/.cache/settings-comparison");
mkdirSync(out, { recursive: true });
await build({
  ...createEsbuildOptions(out, false),
  target: "es2022",
  entryPoints: { auto: path.join(PACKAGE_ROOT, "docs/ui/frontend-preview.tsx") },
  plugins: [
    {
      name: "preview-auto-fill",
      setup(builder) {
        builder.onLoad({filter: /[\\/](auto-fill-settings-page|auto-fill-fields)\.tsx$/},({path:file})=>({
          loader:"tsx",contents:execFileSync("git",["show","5a0f4ff:"+path.relative(PACKAGE_ROOT,file).replaceAll("\\","/")],{cwd:PACKAGE_ROOT,encoding:"utf8"})
        }));
      },
    },
  ],
});
writeFileSync(path.join(out, "auto.css"), compileLumaStyles(path.join(dir, "auto-fill.css")));
writeFileSync(
  path.join(out, "auto.html"),
  `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Memory · 自动填表</title><link rel="stylesheet" href="auto.css">
<body style="margin:0;background:#e4e4e7"><div id="root"></div>
<script type="module">await import(location.hash==="#before"?"./auto.js":"./app.js")</script>
<script>
const steps=["nav-settings","open-settings-auto-fill"];
const observer=new MutationObserver(()=>{
 const btn=document.querySelector('[data-action="'+steps[0]+'"]');
 if(!btn)return;
 steps.shift();
 if(!steps.length)observer.disconnect();
 btn.click();
});
observer.observe(document.body,{childList:true,subtree:true});
</script></body></html>`,
);
copyFileSync(path.join(dir, "compare.html"), path.join(out, "compare.html"));
