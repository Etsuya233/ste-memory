import { build } from "esbuild";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createEsbuildOptions, PACKAGE_ROOT } from "../../../scripts/build-lib.ts";
import { compileLumaStyles } from "../../../scripts/luma-styles.ts";
const dir = fileURLToPath(new URL(".", import.meta.url));
const out = path.join(PACKAGE_ROOT, "node_modules/.cache/agent-comparison");
mkdirSync(out, { recursive: true });
const read = (file) => readFileSync(path.resolve(dir, file), "utf8").replaceAll("\r\n", "\n");
const write = (file, data) => writeFileSync(path.join(out, file), data);
function fixture(file) {
  return read(file)
    .replace(
      "...structuredClone(DEFAULT_SETTINGS),",
      `...structuredClone(DEFAULT_SETTINGS),
      ...(location.search.includes("empty")?{}:{
      agentConnections:[
        {id:"preview-fill",name:"日常填表",model:"deepseek-chat",apiKey:"",baseUrl:"https://api.example.com/v1",
          ...(location.search.includes("sample") ? {customHeaders:{"X-Region":"ap-southeast-1"}} : {})},
        {id:"preview-fast",name:"快速响应",model:"gpt-4.1-mini",apiKey:"",baseUrl:"https://proxy.example.com/openai/v1"},
        {id:"preview-local",name:"本地模型",model:"qwen3-8b",apiKey:"",baseUrl:"http://localhost:8080/v1"}
      ],fillTaskConnectionId:"preview-fill"}),`,
    )
    .replace(
      '["preview-chat", "preview-reasoning"]',
      '["deepseek-chat","deepseek-reasoner","gpt-4.1-mini","qwen3-8b"]',
    )
    .replace(
      "<Button onClick={() => setOpen(true)}>打开预览</Button>",
      "{!open && <Button onClick={() => setOpen(true)}>打开预览</Button>}",
    )
    .replace(
      /预览对话<\/span>\s*<NativeSelect[\s\S]*?<\/NativeSelect>/,
      "模拟连接 · 请勿填写真实密钥</span>",
    );
}
function design(file) {
  return read(file)
    .replace(
      '<PageSection title="默认 Agent 连接">',
      `<PageSection title="默认连接" meta={<span className="ste:text-xs ste:text-muted-foreground">自动保存，仅影响新任务</span>} bodyClassName="ste:py-1.5">`,
    )
    .replace('setNotice("连接选择已保存。");', 'setNotice("已保存");')
    .replace(") : notice ? (", ') : notice && notice !== "已保存" ? (')
    .replace(
      ">自动保存，仅影响新任务</span>",
      ' role="status">{busy ? "保存中…" : notice === "已保存" ? "已保存，仅影响新任务" : "自动保存，仅影响新任务"}</span>',
    )
    .replace('className="ste:gap-5"', 'className="ste:gap-0"')
    .replace('"表格填写 Agent"', '"表格填写"')
    .replace('["queryChat", "Agent"]', '["queryChat", "Agent 对话"]')
    .replace(
      "<Field key={target}>",
      '<Field key={target} orientation="horizontal" className="ste:min-h-12 ste:gap-2">',
    )
    .replace('className="ste:w-full"', 'className="ste:min-w-0 ste:w-[65%] ste:max-w-72"')
    .replace(
      "跟随 SillyTavern 当前连接</NativeSelectOption>",
      "跟随 SillyTavern</NativeSelectOption>",
    )
    .replace(/<FieldDescription>选择后.*?<\/FieldDescription>/, "")
    .replace(/<span [^>]*>\s*\{settings.agentConnections.length\} 个\s*<\/span>/, "")
    .replace('description="可以新建 OpenAI 兼容连接，也可以继续跟随 SillyTavern。"', "")
    .replace(
      "<ItemTitle>{connection.name}</ItemTitle>",
      '<ItemTitle className="ste:text-sm ste:break-all">{connection.name}</ItemTitle>',
    )
    .replace("<ItemContent>", '<ItemContent className="ste:min-w-0">')
    .replace('className="ste:break-all"', 'className="ste:break-all ste:text-xs"')
    .replace("{connection.baseUrl} · {connection.model}", "{connection.model}")
    .replace(
      "<ItemActions>",
      `<ItemActions>
      <span className="ste:whitespace-nowrap ste:text-xs ste:text-muted-foreground">
        {[settings.fillTaskConnectionId===connection.id && "填表",settings.queryChatConnectionId===connection.id && "对话"].filter(Boolean).join(" · ")}
      </span>`,
    )
    .replace("连接成功，获取到", "已连接 · ")
    .replace(" 个模型。", " 个模型")
    .replace('<FieldGroup className="ste:gap-5">', '<FieldGroup className="ste:gap-3">')
    .replaceAll("<Field>", '<Field className="ste:gap-1.5">')
    .replace(">连接名称</FieldLabel>", ">名称</FieldLabel>")
    .replace(
      'id="agent-connection-name"',
      'id="agent-connection-name" placeholder="例如，日常填表"',
    )
    .replace(">API Base URL</FieldLabel>", ">API 地址（Base URL）</FieldLabel>")
    .replace(/<FieldDescription>通过 SillyTavern.*?<\/FieldDescription>/, "")
    .replace('label="API Key"', 'label="API Key" placeholder="可选"')
    .replace(
      /<SecretInput\s+(id=\{\x60header-value-.*?\x60\})\s+label=\{.*?\x60\}/,
      '<Input $1 type="text" autoComplete="off" autoCapitalize="none" spellCheck={false}',
    )
    .replace(
      /<PageSection\s+title="模型"[\s\S]*?<\/PageSection>/,
      read("agent-model.tsx").trimEnd().replace(/;$/, ""),
    )
    .replace(
      'title="自定义请求头"',
      `title="自定义请求头"
      data-empty-headers={draft.headerRows.length === 0 || undefined}
      bodyClassName={draft.headerRows.length ? "" : "ste:hidden"}`,
    )
    .replace(/<span [^>]*>\s*\{draft.headerRows.length\} 个\s*<\/span>/, "")
    .replace(
      "请求头名称不能重复，Content-Type 固定为 application/json。",
      "名称不可重复，Content-Type 固定为 application/json。",
    )
    .replace(
      'type="button" variant="destructive" onClick={() => setDeleting(true)}',
      'type="button" variant="ghost" className="ste:self-center ste:text-destructive ste:hover:text-destructive" onClick={() => setDeleting(true)}',
    );
}
for (const entry of ["before", "after"]) {
  await build({
    ...createEsbuildOptions(out, false),
    target: "es2022",
    sourcemap: false,
    entryPoints: { [entry]: path.join(PACKAGE_ROOT, "docs/ui/frontend-preview.tsx") },
    plugins: [
      {
        name: "agent-preview",
        setup(builder) {
          builder.onLoad({ filter: /frontend-preview\.tsx$/ }, ({ path }) => ({
            loader: "tsx",
            contents: fixture(path),
          }));
          if (entry === "after")
            builder.onLoad({ filter: /connections-page\.tsx$/ }, ({ path }) => ({
              loader: "tsx",
              contents: design(path),
            }));
        },
      },
    ],
  });
}
write("agent.css", compileLumaStyles(path.join(dir, "agent.css")));
write(
  "agent.html",
  `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Memory · Agent 连接</title><link rel="stylesheet" href="agent.css">
<body style="margin:0;background:#e4e4e7"><div id="root"></div>
<script type="module">await import(location.hash==="#before"?"./before.js":"./after.js")</script>
<script>
const steps=["nav-settings","open-settings-connections"];
if(location.search.includes("edit"))steps.push("edit-connection");
if(location.search.includes("new"))steps.push("create-connection");
if(location.search.includes("sample"))steps.push("test-connection");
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
for (const view of ["compare", "edit", "new", "empty"]) {
  write(
    view + ".html",
    read("compare.html")
      .replace(
        "<nav>",
        `<nav><select aria-label="对比页面" onchange="location.href=this.value">
    ${[
      ["compare", "连接列表"],
      ["edit", "编辑连接"],
      ["new", "新建连接"],
      ["empty", "空列表"],
    ]
      .map(
        ([key, label]) =>
          '<option value="' +
          key +
          '.html" ' +
          (key === view ? "selected" : "") +
          ">" +
          label +
          "</option>",
      )
      .join("")}
    </select>`,
      )
      .replace("padding: 5px 30px;", "padding: 5px 18px;")
      .replace(
        "button {",
        "select {font:inherit; padding:4px; background:transparent; color:inherit; border:0; margin-right:12px;} button {",
      )
      .replace(
        "<script>",
        `<script>
        if (location.search.includes("sample") && location.pathname.endsWith("edit.html")) {
          for (const element of document.querySelectorAll('iframe,header a')) {
            const attr = element.tagName==="IFRAME"?"src":"href";
            element.setAttribute(attr,element.getAttribute(attr).replace("?edit","?edit&sample"));
          }
        }
      `,
      )
      .replaceAll("自动填表", "Agent 连接")
      .replaceAll("auto.html", "agent.html" + (view === "compare" ? "" : "?" + view)),
  );
}
