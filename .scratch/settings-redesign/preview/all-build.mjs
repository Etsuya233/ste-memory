import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createEsbuildOptions, PACKAGE_ROOT } from "../../../scripts/build-lib.ts";
import { compileLumaStyles } from "../../../scripts/luma-styles.ts";
const here = fileURLToPath(new URL(".", import.meta.url));
const read = (f) => readFileSync(path.resolve(here, f), "utf8").replaceAll("\r\n", "\n");
const out = path.join(PACKAGE_ROOT, "node_modules/.cache/agent-comparison");
mkdirSync(out, { recursive: true });
const write = (name, data) => writeFileSync(path.join(out, name), data);
const prototypes = new Map(
  ["tasks-page.tsx", "task-progress.tsx", "task-chat-config.tsx"].map((name) => [
    path.resolve(PACKAGE_ROOT, "src/frontend/pages/tasks", name),
    read("../../tasks-redesign/preview/" + name),
  ]),
);
const routes = {
  tasks: ["填表任务"],
  vectors: ["向量任务", "tasks", "!向量任务"],
  overview: ["设置首页"],
  embedding: ["Embedding 连接"],
  rerank: ["重排设置"],
  "agent-presets": ["Agent 提示词预设"],
  prompts: ["编辑提示词", "agent-presets", "open-agent-preset:1"],
  "table-presets": ["表格预设"],
  structure: ["表格与字段", "table-presets", "open-table-preset"],
  cleaning: ["清洗规则"],
  tags: ["编辑清洗规则", "cleaning", "edit-cleaning-rule"],
  macros: ["记忆宏"],
  builtin: ["内置宏", "macros", "open-builtin-macros"],
  maintenance: ["备份与空间维护"],
  history: ["历史版本", "maintenance", "!历史版本"],
  "history-settings": ["自动保存设置", "maintenance", "!历史版本", "!自动保存设置"],
  logs: ["运行日志"],
  search: ["向量搜索"],
  sql: ["SQL 控制台"],
  connections: ["Agent 连接"],
  edit: ["编辑 Agent 连接", "connections", "edit-connection"],
  sample: ["模型与请求头", "connections", "edit-connection", "test-connection"],
  new: ["新建 Agent 连接", "connections", "create-connection"],
  empty: ["空连接列表", "connections"],
};
const changed = execFileSync(
  "git",
  [
    "diff",
    "--name-only",
    "--diff-filter=M",
    "67c00fa",
    "--",
    "src/frontend/pages/settings",
    "src/frontend/pages/activity",
    "src/frontend/pages/sql",
    "src/frontend/pages/search",
    "src/frontend/pages/maintenance",
    "src/frontend/components/page-section.tsx",
  ],
  { encoding: "utf8", cwd: PACKAGE_ROOT },
)
  .trim()
  .split(/\r?\n/);
const before = new Map(
  changed
    .filter((f) => f.endsWith(".tsx"))
    .map((f) => [
      path.resolve(PACKAGE_ROOT, f),
      execFileSync("git", ["show", "67c00fa:" + f], { encoding: "utf8", cwd: PACKAGE_ROOT }),
    ]),
);
const fixture = read(path.join(PACKAGE_ROOT, "docs/ui/frontend-preview.tsx"))
  .replace(
    "...structuredClone(DEFAULT_SETTINGS),",
    `...structuredClone(DEFAULT_SETTINGS),
...(location.search.includes("empty")?{}:{
agentConnections:[
{id:"preview-fill",name:"日常填表",model:"deepseek-chat",apiKey:"",baseUrl:"https://api.example.com/v1",
...(location.search.includes("sample")?{customHeaders:{"X-Region":"ap-southeast-1"}}:{})},
{id:"preview-fast",name:"快速响应",model:"gpt-4.1-mini",apiKey:"",baseUrl:"https://proxy.example.com/openai/v1"},
{id:"preview-local",name:"本地模型",model:"qwen3-8b",apiKey:"",baseUrl:"http://localhost:8080/v1"}],fillTaskConnectionId:"preview-fill"}),`,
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
    "模拟数据 · 请勿填写真实密钥</span>",
  );
for (const name of ["before", "after"])
  await build({
    ...createEsbuildOptions(out, false),
    target: "es2022",
    sourcemap: false,
    entryPoints: { [name]: path.join(PACKAGE_ROOT, "docs/ui/frontend-preview.tsx") },
    plugins: [
      {
        name: "compare",
        setup(ctx) {
          ctx.onLoad({ filter: /frontend-preview\.tsx$/ }, () => ({
            loader: "tsx",
            contents: fixture,
          }));
          if (name === "after")
            ctx.onLoad({ filter: /\.tsx$/ }, ({ path }) =>
              prototypes.has(path) ? { loader: "tsx", contents: prototypes.get(path) } : undefined,
            );
          if (name === "before")
            ctx.onLoad({ filter: /\.tsx$/ }, ({ path }) =>
              before.has(path) ? { loader: "tsx", contents: before.get(path) } : undefined,
            );
        },
      },
    ],
  });
write("old.txt", [...before.values(), ...prototypes.values()].join("\n"));
write("styles.css", '@import "../../../src/frontend/theme.css";\n@source "./old.txt";');
write("agent.css", compileLumaStyles(path.join(out, "styles.css")));
write(
  "agent.html",
  `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Memory · 工作台</title><link rel="stylesheet" href="agent.css">
<body style="margin:0;background:#e4e4e7"><div id="root"></div>
<script type="module">await import(location.hash==="#before"?"./before.js":"./after.js")</script>
<script>
const routes=${JSON.stringify(routes)};
const view=new URLSearchParams(location.search).get("view") || (location.search.includes('sample')?'sample':location.search.includes('edit')?'edit':location.search.includes('new')?'new':location.search.includes('empty')?'empty':'connections');
const [name,root=view,...more]=routes[view]||routes.embedding;
const steps=root==="tasks"?["nav-tasks",...more]:root==="overview"?["nav-settings"]:["nav-settings","open-settings-"+root,...more];
const observer=new MutationObserver(()=>{
 if(!steps.length)return;
 const [step,n]=steps[0].split(":");
 const btn=step.startsWith("!")?[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===step.slice(1)):document.querySelectorAll('[data-action="'+step+'"]')[n||0];
 if(!btn||btn.disabled)return;
 steps.shift();
 if(!steps.length)observer.disconnect();
 btn.click();
});
observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:["disabled"]});
</script></body></html>`,
);
for (const file of ["compare", "new", "edit", "empty"])
  write(
    file + ".html",
    read("all.html")
      .replace("ROUTE_MAP", JSON.stringify(routes))
      .replace("INITIAL_VIEW", file === "compare" ? "embedding" : file),
  );
