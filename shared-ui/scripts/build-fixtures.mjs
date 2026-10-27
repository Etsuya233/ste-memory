import { mkdir, cp, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { buildUI, workspace } from "./build.mjs";

const destination = path.join(workspace, ".acceptance");
await mkdir(destination, { recursive: true });
const manifests = [];
for (const id of ["a", "b"]) {
  const version = await buildUI({
    fixture: `consumer-${id}`,
    outDir: path.join(destination, `ui-${id}`),
    updateSource: false,
  });
  const result = await build({
    entryPoints: [path.join(workspace, "fixtures/consumer.tsx")],
    bundle: true,
    format: "esm",
    target: "es2022",
    jsx: "automatic",
    outfile: path.join(destination, `${id}.js`),
    alias: {
      "@ste/ui": path.join(version.outDir, "index.js"),
      react: path.join(workspace, "playground/node_modules/react"),
      "react-dom": path.join(workspace, "playground/node_modules/react-dom"),
    },
    nodePaths: [
      path.join(workspace, "playground/node_modules"),
      path.join(workspace, "packages/ui/node_modules"),
    ],
    define: { "process.env.NODE_ENV": '"production"' },
    sourcemap: true,
    metafile: true,
  });
  await writeFile(
    path.join(destination, `${id}.metafile.json`),
    JSON.stringify(result.metafile, null, 2) + "\n",
  );
  await cp(path.join(version.outDir, "styles.css"), path.join(destination, `${id}.css`));
  await cp(path.join(version.outDir, "fonts"), path.join(destination, "fonts"), {
    recursive: true,
  });
  manifests.push(version);
}
await writeFile(path.join(destination, "builds.json"), JSON.stringify(manifests, null, 2) + "\n");
console.log("Built two independent React/Base UI consumers with distinct stylesheet inputs.");
