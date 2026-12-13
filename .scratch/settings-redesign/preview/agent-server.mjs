import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
const wifi = process.env.STE_PREVIEW_LAN_IP;
if (wifi && (!isIPv4(wifi) || !/^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(wifi))) {
  throw new Error("STE_PREVIEW_LAN_IP must be a private IPv4 address");
}
const subnet = wifi?.slice(0, wifi.lastIndexOf(".") + 1);
const port = 18848;
const root = new URL("../../../node_modules/.cache/agent-comparison/", import.meta.url);
const files = new Set([
  "compare.html",
  "edit.html",
  "new.html",
  "empty.html",
  "agent.html",
  "before.js",
  "after.js",
  "agent.css",
]);
const types = { html: "text/html", css: "text/css", js: "text/javascript" };
for (const host of wifi ? ["127.0.0.1", wifi] : ["127.0.0.1"]) {
  createServer(async (req, res) => {
    const remote = req.socket.remoteAddress;
    const file = req.url.split("?")[0].slice(1) || "compare.html";
    if (
      !(remote === "127.0.0.1" || (subnet && remote?.startsWith(subnet))) ||
      !["GET", "HEAD"].includes(req.method) ||
      !files.has(file)
    ) {
      res.writeHead(404).end();
      return;
    }
    try {
      const data = await readFile(new URL(file, root));
      res
        .writeHead(200, {
          "Content-Type": types[file.split(".").pop()] + "; charset=utf-8",
          "Content-Length": data.byteLength,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'none'",
          "Referrer-Policy": "no-referrer",
        })
        .end(req.method === "HEAD" ? undefined : data);
    } catch {
      res.writeHead(404).end();
    }
  }).listen(port, host, () => console.log("http://" + host + ":" + port + "/"));
}
