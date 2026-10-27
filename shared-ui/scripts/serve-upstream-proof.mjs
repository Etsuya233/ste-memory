import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const proofOutput = fileURLToPath(new URL("../.upstream-proof/", import.meta.url));

export const proofAssets = [
  "a.js",
  "b.js",
  "a.css",
  "b.css",
  "reference.css",
  "fonts/inter-latin-wght-normal.woff2",
  "fonts/geist-latin-wght-normal.woff2",
];
export const assetType = (name) =>
  name.endsWith(".woff2") ? "font/woff2" : name.endsWith(".js") ? "text/javascript" : "text/css";

export function createProofServer() {
  return createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      const reference = url.searchParams.has("reference");
      const ids = reference ? ["a"] : ["a", "b"];
      const css = reference ? ["reference"] : url.searchParams.has("reverse") ? ["b", "a"] : ids;
      const hostCss = reference
        ? ""
        : "button,input{font-family:serif;text-shadow:1px 1px red;border-radius:0}label{margin:24px;color:purple}:root{--primary:red;--radius:99px}";
      response.setHeader("Content-Type", "text/html;charset=utf-8");
      response.end(`<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:24px;background:#e9e9e9}main{display:flex;flex-wrap:wrap;gap:24px;align-items:flex-start}${hostCss}</style></head><body><h1>Luma 上游源码保留验证</h1><p>组件直接来自上游快照；主题与宿主适配集中处理。</p><button id="host-control">宿主按钮</button><main>${ids.map((id) => `<div id="${id}"></div>`).join("")}</main><script type="module">
        for (const name of ${JSON.stringify(css)}) {
          const link=document.createElement('link');link.rel='stylesheet';link.href='./'+name+'.css';
          const ready=new Promise((resolve,reject)=>{link.onload=resolve;link.onerror=reject});document.head.append(link);await ready;
        }
        window.__proofInstances={};
        for (const id of ${JSON.stringify(ids)}) {const module=await import('./'+id+'.js');window.__proofInstances[id]=module.mount(document.getElementById(id),id);}
      </script></body></html>`);
      return;
    }
    const name = url.pathname.slice(1);
    if (!proofAssets.includes(name)) {
      response.writeHead(404);
      response.end();
      return;
    }
    try {
      const content = await readFile(path.join(proofOutput, name));
      response.setHeader("Content-Type", assetType(name));
      response.end(content);
    } catch (error) {
      response.writeHead(500);
      response.end(String(error));
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await readFile(path.join(proofOutput, "manifest.json"));
  const server = createProofServer();
  const port = Number(process.env.STE_UI_PROOF_PORT ?? 8804);
  server.listen(port, "127.0.0.1", () => console.log(`Upstream proof: http://127.0.0.1:${port}/`));
}
