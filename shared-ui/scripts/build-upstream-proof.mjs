import { readFile, writeFile, readdir, mkdir, cp } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import postcss from "postcss";
import cascadeLayers from "@csstools/postcss-cascade-layers";
import nesting from "postcss-nesting";
import selectorParser from "postcss-selector-parser";
import { build } from "esbuild";

export const workspace = fileURLToPath(new URL("../", import.meta.url));
export const proofDirectory = path.join(workspace, "fixtures/upstream-preservation");
export const proofOutput = path.join(workspace, ".upstream-proof");
const upstream = path.join(workspace, "packages/ui/upstream/base-luma");
const styles = path.join(workspace, "packages/ui/src/styles");

async function isolateCss(css, scopeId, scoped) {
  let ast = postcss.parse(css.replaceAll("__SCOPE__", scopeId));
  const root = `[data-ste-ui="${scopeId}"]`;
  const properties = new Map();
  const animations = new Map();
  ast.walkAtRules((rule) => {
    if (rule.name === "property")
      properties.set(rule.params, `--${scopeId}-${rule.params.slice(2)}`);
    if (rule.name.endsWith("keyframes")) animations.set(rule.params, `${scopeId}-${rule.params}`);
    if (
      ![
        "layer",
        "media",
        "supports",
        "container",
        "starting-style",
        "property",
        "keyframes",
        "-webkit-keyframes",
        "font-face",
      ].includes(rule.name)
    ) {
      throw new Error(`Unsupported CSS at-rule in upstream proof: @${rule.name}`);
    }
  });
  const rename = (value) => {
    let renamed = value.replace(
      /--[\w-]+/g,
      (name) =>
        properties.get(name) ?? (name.startsWith("--tw-") ? `--${scopeId}-${name.slice(2)}` : name),
    );
    renamed = renamed.replace(/\bste-(geist|inter)\b/g, (_, font) => `${scopeId}-${font}`);
    for (const [original, replacement] of animations) {
      if (!/^[a-zA-Z_][\w-]*$/.test(original))
        throw new Error(`Unsupported animation name: ${original}`);
      renamed = renamed.replace(new RegExp(`(?<![\\w-])${original}(?![\\w-])`, "g"), replacement);
    }
    return renamed;
  };
  ast.walkAtRules((rule) => {
    if (rule.name.endsWith("keyframes")) rule.params = animations.get(rule.params);
    else rule.params = rename(rule.params);
    if (rule.name === "font-face") {
      const family = rule.nodes.find((node) => node.type === "decl" && node.prop === "font-family");
      if (!family || !/^(["']?)ste-(geist|inter)\1$/.test(family.value))
        throw new Error("Unmapped font family.");
    }
  });
  ast.walkDecls((declaration) => {
    declaration.prop = rename(declaration.prop);
    declaration.value = rename(declaration.value);
  });
  // The reference keeps native nesting and layers. Normalize nesting before
  // scope insertion and layer lowering, including nested @supports declarations.
  if (!scoped) return ast.toString();
  const normalized = await postcss([nesting()]).process(ast, { from: undefined });
  if (normalized.warnings().length)
    throw new Error(
      normalized
        .warnings()
        .map((warning) => warning.toString())
        .join("\n"),
    );
  ast = normalized.root;
  ast.walkRules((rule) => {
    if (rule.parent.type === "atrule" && rule.parent.name.endsWith("keyframes")) return;
    const selectors = [];
    selectorParser((list) =>
      list.each((selector) => {
        const value = selector.toString().trim();
        if ([":root", ":host", "html", "body"].includes(value)) {
          selectors.push(root);
        } else if (["*", "::before", "::after", "::backdrop"].includes(value)) {
          selectors.push(value === "*" ? root : `${root}${value}`, `${root} ${value}`);
        } else if (value.includes(root)) {
          const attributes = [];
          selector.walkAttributes((attribute) => {
            if (attribute.attribute === "data-ste-ui") attributes.push(attribute);
          });
          if (attributes.length !== 1 || selector.nodes[0] !== attributes[0])
            throw new Error(`Unsafe root selector: ${value}`);
          const combinator = selector.nodes.find((node) => node.type === "combinator");
          if (combinator && ![" ", ">"].includes(combinator.value))
            throw new Error(`Root selector escapes to sibling: ${value}`);
          selectors.push(value);
        } else {
          selectors.push(`${root} ${value}`);
        }
      }),
    ).processSync(rule.selector);
    rule.selector = selectors.join(", ");
  });
  // Process the entire bundle once, retaining layer order through specificity.
  const result = await postcss([cascadeLayers()]).process(ast, { from: undefined });
  if (result.warnings().length)
    throw new Error(
      result
        .warnings()
        .map((warning) => warning.toString())
        .join("\n"),
    );
  result.root.walkAtRules("layer", () => {
    throw new Error("Untransformed layer in proof output.");
  });
  return result.css;
}

export async function buildUpstreamProof() {
  const components = ["button", "input", "dialog"];
  const sourceFiles = components.map((name) => path.join(upstream, `${name}.tsx`));
  const scanFiles = [...sourceFiles, path.join(proofDirectory, "consumer.tsx")];
  const sources = await Promise.all(
    scanFiles.map(async (file) => ({
      file,
      content: await readFile(file, "utf8"),
      extension: "tsx",
    })),
  );
  const candidates = new Scanner({}).scanFiles(
    sources.map(({ content, extension }) => ({ content, extension })),
  );
  if (!candidates.length) throw new Error("The proof source scan produced no candidates.");
  const upstreamCss = postcss.parse(await readFile(path.join(upstream, "index.css"), "utf8"));
  const theme = upstreamCss.nodes
    .find((node) => node.type === "atrule" && node.name === "theme")
    .clone();
  theme.walkDecls("--font-sans", (declaration) => {
    declaration.value = "var(--ste-font-family)";
  });
  const bridge = await readFile(path.join(proofDirectory, "styles.css"), "utf8");
  const mappedVariables = new Set();
  postcss.parse(bridge).walkDecls((declaration) => {
    if (declaration.prop.startsWith("--")) mappedVariables.add(declaration.prop);
  });
  const defaults = upstreamCss.nodes
    .filter((node) => node.type === "rule" && [":root", ".dark"].includes(node.selector))
    .map((node) => {
      const clone = node.clone();
      clone.walkDecls((declaration) => {
        if (mappedVariables.has(declaration.prop)) declaration.remove();
      });
      clone.selector =
        node.selector === ":root"
          ? '[data-ste-ui="__SCOPE__"]'
          : '[data-ste-ui="__SCOPE__"][data-tone="dark"]';
      return clone.toString();
    })
    .join("\n");
  const tokenCss = await readFile(path.join(styles, "nova.css"), "utf8");
  const lumaCss = postcss.parse(await readFile(path.join(styles, "luma.css"), "utf8"));
  const lumaTokens = lumaCss.nodes
    .filter(
      (node) =>
        (node.type === "atrule" && node.name === "font-face") ||
        (node.type === "rule" &&
          node.selector === '[data-ste-ui="__SCOPE__"][data-appearance="luma"]'),
    )
    .map((node) => node.toString())
    .join("\n");
  const geist = postcss
    .parse(await readFile(path.join(styles, "base.css"), "utf8"))
    .nodes.find((node) => node.type === "atrule" && node.name === "font-face");
  const compiler = await compile(
    `${bridge}\n${theme}\n${defaults}\n${tokenCss}\n${geist}\n${lumaTokens}`,
    { base: proofDirectory, onDependency() {} },
  );
  const compiled = compiler.build(candidates);
  const fonts = await Promise.all(
    (await readdir(path.join(styles, "fonts")))
      .sort()
      .map(async (name) => [name, await readFile(path.join(styles, "fonts", name))]),
  );
  const fingerprints = sources.map(({ file, content }) => ({
    file: path.relative(workspace, file).replaceAll("\\", "/"),
    sha256: createHash("sha256").update(content).digest("hex"),
  }));
  const builds = [];
  await mkdir(proofOutput, { recursive: true });
  for (const [id, border] of [
    ["a", 2],
    ["b", 4],
  ]) {
    const input = `${compiled}\n[data-ste-ui="__SCOPE__"] { --proof-border: ${border}px; }`;
    const digest = createHash("sha256")
      .update(input)
      .update(await readFile(fileURLToPath(import.meta.url)))
      .update(await readFile(path.join(workspace, "pnpm-lock.yaml")));
    for (const [name, content] of fonts) digest.update(name).update(content);
    const scopeId = `ste-proof-${digest.digest("hex").slice(0, 12)}`;
    await writeFile(path.join(proofOutput, `${id}.css`), await isolateCss(input, scopeId, true));
    if (id === "a")
      await writeFile(
        path.join(proofOutput, "reference.css"),
        await isolateCss(input, scopeId, false),
      );
    const adapter = path.join(proofDirectory, "dialog-adapter.tsx");
    const result = await build({
      entryPoints: [path.join(proofDirectory, "consumer.tsx")],
      outfile: path.join(proofOutput, `${id}.js`),
      bundle: true,
      format: "esm",
      jsx: "automatic",
      target: "es2022",
      metafile: true,
      alias: {
        react: path.join(workspace, "playground/node_modules/react"),
        "react-dom": path.join(workspace, "playground/node_modules/react-dom"),
        "@/components/ui/button": path.join(upstream, "button.tsx"),
      },
      nodePaths: [
        path.join(workspace, "node_modules"),
        path.join(workspace, "packages/ui/node_modules"),
      ],
      define: { "process.env.NODE_ENV": '"production"' },
      plugins: [
        {
          name: "proof-host-adapter",
          setup(builder) {
            builder.onResolve({ filter: /^@base-ui\/react\/dialog$/ }, (args) =>
              args.importer === path.join(upstream, "dialog.tsx") ? { path: adapter } : undefined,
            );
            builder.onLoad({ filter: /[\\/]src[\\/]build-scope\.ts$/ }, () => ({
              contents: `export const BUILD_SCOPE_ID = ${JSON.stringify(scopeId)} as const;`,
              loader: "ts",
            }));
          },
        },
      ],
    });
    await writeFile(
      path.join(proofOutput, `${id}.metafile.json`),
      JSON.stringify(result.metafile, null, 2),
    );
    builds.push({ id, border, scopeId });
  }
  await cp(path.join(styles, "fonts"), path.join(proofOutput, "fonts"), { recursive: true });
  const manifest = {
    builds,
    sourceFingerprints: fingerprints,
    candidates,
    sourcePolicy:
      "Pristine shadcn components are bundled directly; only the Base UI Dialog module import is redirected.",
  };
  await writeFile(path.join(proofOutput, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(
    JSON.stringify({
      builds,
      scannedCandidates: candidates.length,
      pristineComponents: components,
    }),
  );
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await buildUpstreamProof();
