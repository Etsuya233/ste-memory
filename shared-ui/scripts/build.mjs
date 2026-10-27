import { readFile, writeFile, mkdir, readdir, cp } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import ts from "typescript";
import { compile } from "@tailwindcss/node";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import { rollup } from "rollup";
import { transform } from "esbuild";

export const workspace = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const ui = path.join(workspace, "packages/ui");
const styles = path.join(ui, "src/styles");
const config = {
  transform: 1,
  prefix: "sui",
  target: "es2022",
  layers: "reject",
  internal: ["--tw-", "--sui-", "--ste-internal-"],
};

export async function buildUI({
  fixture = "",
  outDir = path.join(ui, "dist"),
  updateSource = true,
} = {}) {
  outDir = path.resolve(outDir);
  if (!outDir.startsWith(workspace + path.sep))
    throw new Error("Build output must stay inside shared-ui.");
  const names = ["base.css", "nova.css", "luma.css", "ios26.css", "utilities.css"];
  const inputs = await Promise.all(
    names.map(async (name) => [name, await readFile(path.join(styles, name), "utf8")]),
  );
  const fixtureCss = fixture
    ? `\n@property --ste-internal-opacity { syntax: "<number>"; inherits: false; initial-value: 1; }\n[data-slot="button"] { --ste-internal-fixture: ${JSON.stringify(fixture)}; opacity: var(--ste-internal-opacity); border-bottom-width: ${fixture === "consumer-a" ? 2 : 4}px; }\n`
    : "";
  const fonts = await Promise.all(
    (await readdir(path.join(styles, "fonts")))
      .sort()
      .map(async (name) => [name, await readFile(path.join(styles, "fonts", name))]),
  );
  const tools = JSON.parse(
    await readFile(path.join(workspace, "package.json"), "utf8"),
  ).devDependencies;
  const digest = createHash("sha256")
    .update(await readFile(fileURLToPath(import.meta.url)))
    .update(JSON.stringify(config))
    .update(JSON.stringify(tools))
    .update(JSON.stringify(inputs))
    .update(fixtureCss);
  for (const [name, content] of fonts) digest.update(name).update(content);
  const contentHash = digest.digest("hex");
  const scopeId = `ste-${contentHash.slice(0, 12)}`;
  const scopeSource = `// Generated from stylesheet inputs and transform configuration.\nexport const BUILD_SCOPE_ID = ${JSON.stringify(scopeId)} as const;\n`;
  const utilitySource = inputs.find(([name]) => name === "utilities.css")[1];
  const compiler = await compile(utilitySource, { base: styles, onDependency() {} });
  const utilities = compiler.build([
    "sui:bg-background",
    "sui:text-foreground",
    "sui:bg-primary",
    "sui:text-primary-foreground",
    "sui:bg-muted",
    "sui:text-muted-foreground",
    "sui:border-border",
  ]);
  const cssInput =
    inputs
      .filter(([name]) => name !== "utilities.css")
      .map(([, css]) => css)
      .join("\n") +
    utilities +
    fixtureCss;
  const cssAst = postcss.parse(cssInput.replaceAll("__SCOPE__", scopeId));
  const rootSelector = `[data-ste-ui="${scopeId}"]`;
  const keyframes = new Map();
  cssAst.walkAtRules((rule) => {
    if (rule.name === "layer")
      throw new Error("Layered input requires an explicit cascade-preserving transform.");
    if (
      ![
        "media",
        "supports",
        "container",
        "starting-style",
        "font-face",
        "property",
        "keyframes",
        "-webkit-keyframes",
      ].includes(rule.name)
    )
      throw new Error(`Unsupported CSS at-rule requires an isolation strategy: @${rule.name}`);
    if (rule.name === "font-face") {
      const family = rule.nodes.find((node) => node.type === "decl" && node.prop === "font-family");
      if (!family || !/^(["']?)ste-(geist|inter)\1$/.test(family.value))
        throw new Error("Font family requires an explicit namespace mapping.");
    }
    if (rule.name === "property" && !/^--(?:tw-|sui-|ste-internal-)[\w-]+$/.test(rule.params))
      throw new Error("Global property registration must use an internal namespace.");
    if (rule.name.endsWith("keyframes")) {
      const old = rule.params;
      if (!/^[a-zA-Z_][\w-]*$/.test(old))
        throw new Error("Keyframe names must use a simple CSS identifier.");
      const next = `${scopeId}-${old}`;
      keyframes.set(old, next);
      rule.params = next;
    }
  });
  const rewriteNames = (value) => {
    let next = value.replace(
      /--(?:tw-|sui-|ste-internal-)[\w-]+/g,
      (name) => `--${scopeId}-${name.slice(2)}`,
    );
    next = next.replace(/\bste-(geist|inter)\b/g, (_, font) => `${scopeId}-${font}`);
    for (const [old, scoped] of keyframes)
      next = next.replace(new RegExp(`(?<![\\w-])${old}(?![\\w-])`, "g"), scoped);
    return next;
  };
  cssAst.walkAtRules((rule) => {
    rule.params = rewriteNames(rule.params);
  });
  cssAst.walkDecls((decl) => {
    decl.prop = rewriteNames(decl.prop);
    decl.value = rewriteNames(decl.value);
  });
  cssAst.walkRules((rule) => {
    if (rule.parent.type === "atrule" && rule.parent.name.endsWith("keyframes")) return;
    rule.selector = selectorParser((selectors) => {
      selectors.each((selector) => {
        const scopedAttributes = [];
        selector.walkAttributes((attribute) => {
          if (attribute.attribute === "data-ste-ui") scopedAttributes.push(attribute);
        });
        if (scopedAttributes.length) {
          const first = selector.nodes[0];
          if (
            scopedAttributes.length !== 1 ||
            first !== scopedAttributes[0] ||
            first.value !== scopeId ||
            first.operator !== "="
          )
            throw new Error(`Invalid scope selector: ${selector}`);
          const combinator = selector.nodes.find((node) => node.type === "combinator");
          if (combinator && ![" ", ">"].includes(combinator.value))
            throw new Error(`Scope cannot target a sibling: ${selector}`);
        } else {
          selector.prepend(selectorParser.combinator({ value: " " }));
          selector.prepend(
            selectorParser.attribute({
              attribute: "data-ste-ui",
              operator: "=",
              value: scopeId,
              quoteMark: '"',
            }),
          );
        }
      });
    }).processSync(rule.selector);
  });
  cssAst.walkRules((rule) => {
    if (rule.parent.type === "atrule" && rule.parent.name.endsWith("keyframes")) return;
    if (!rule.selector.includes("data-ste-ui")) throw new Error(`Unscoped rule: ${rule.selector}`);
  });
  const declarations = new Map();
  const tsconfig = ts.readConfigFile(path.join(ui, "tsconfig.json"), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(tsconfig.config, ts.sys, ui, { outDir });
  const host = ts.createCompilerHost(parsed.options);
  const readSource = host.readFile;
  host.readFile = (file) =>
    path.resolve(file) === path.join(ui, "src/build-scope.ts") ? scopeSource : readSource(file);
  host.writeFile = (file, content) => declarations.set(file, content);
  const program = ts.createProgram(parsed.fileNames, parsed.options, host);
  const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
  if (diagnostics.length)
    throw new Error(
      ts.formatDiagnosticsWithColorAndContext(diagnostics, {
        getCanonicalFileName: (file) => file,
        getCurrentDirectory: () => ui,
        getNewLine: () => "\n",
      }),
    );
  const emitted = program.emit();
  if (emitted.emitSkipped || emitted.diagnostics.length)
    throw new Error("Type declaration emission failed.");
  const bundle = await rollup({
    input: path.join(ui, "src/index.ts"),
    external: (id) => !id.startsWith(".") && !path.isAbsolute(id),
    plugins: [
      {
        name: "typescript-esm",
        async resolveId(id, importer) {
          if (!id.startsWith(".") || !importer) return null;
          const base = path.resolve(path.dirname(importer), id);
          for (const file of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
            try {
              await readFile(file);
              return file;
            } catch (error) {
              if (error.code !== "ENOENT" && error.code !== "EISDIR") throw error;
            }
          }
          throw new Error(`Cannot resolve ${id} from ${importer}`);
        },
        async load(id) {
          if (id === path.join(ui, "src/build-scope.ts")) return scopeSource;
        },
        async transform(code, id) {
          if (!/\.tsx?$/.test(id)) return null;
          return transform(code.replace(/^['"]use client['"];?/m, ""), {
            loader: id.endsWith(".tsx") ? "tsx" : "ts",
            target: "es2022",
            format: "esm",
            jsx: "automatic",
            sourcemap: true,
            sourcefile: id,
          });
        },
      },
    ],
  });
  await bundle.write({
    dir: outDir,
    format: "esm",
    banner: '"use client";',
    preserveModules: true,
    preserveModulesRoot: path.join(ui, "src"),
    sourcemap: true,
  });
  await bundle.close();
  await writeFile(path.join(outDir, "styles.css"), cssAst.toString());
  await cp(path.join(styles, "fonts"), path.join(outDir, "fonts"), { recursive: true });
  for (const [file, content] of declarations) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  const manifest = { scopeId, digest: contentHash, fixture, inputs: names, transform: config };
  await writeFile(
    path.join(outDir, "build-manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
  if (updateSource) await writeFile(path.join(ui, "src/build-scope.ts"), scopeSource);
  console.log(`Built @ste/ui: ${scopeId} -> ${path.relative(workspace, outDir)}`);
  return { ...manifest, outDir };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await buildUI();
