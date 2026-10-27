import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, writeFile, readdir, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const execute = promisify(execFile);
const workspace = fileURLToPath(new URL("../", import.meta.url));
const packageDirectory = path.join(workspace, "packages/ui");
const rootPackage = JSON.parse(await readFile(path.join(workspace, "package.json"), "utf8"));
const uiPackage = JSON.parse(await readFile(path.join(packageDirectory, "package.json"), "utf8"));
// The target STE plugin uses this React version; the library develops on 19.3.1.
const consumerReactVersion = "19.2.8";
const temporary = await mkdtemp(path.join(tmpdir(), "ste-ui-package-"));
const consumer = path.join(temporary, "consumer");
const pnpm = process.platform === "win32" ? "pnpm.exe" : "pnpm";
await mkdir(consumer);

async function command(program, args, cwd) {
  try {
    return await execute(program, args, { cwd, timeout: 600_000, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) {
    process.stderr.write(error.stdout ?? "");
    process.stderr.write(error.stderr ?? "");
    throw error;
  }
}

console.log(`Packing @ste/ui and installing a clean consumer in ${consumer}`);
await command(pnpm, ["pack", "--pack-destination", temporary], packageDirectory);
const [tarballName] = (await readdir(temporary)).filter((name) => name.endsWith(".tgz"));
if (!tarballName) throw new Error("pnpm pack did not create a tarball.");
const tarball = path.join(temporary, tarballName);
await writeFile(
  path.join(consumer, "package.json"),
  JSON.stringify(
    {
      name: "ste-ui-package-consumer",
      private: true,
      type: "module",
      packageManager: rootPackage.packageManager,
      dependencies: {
        "@ste/ui": `file:${tarball.replaceAll("\\", "/")}`,
        react: consumerReactVersion,
        "react-dom": consumerReactVersion,
      },
      devDependencies: {
        "@types/react": rootPackage.devDependencies["@types/react"],
        "@types/react-dom": rootPackage.devDependencies["@types/react-dom"],
        typescript: rootPackage.devDependencies.typescript,
        esbuild: rootPackage.devDependencies.esbuild,
      },
    },
    null,
    2,
  ) + "\n",
);
await writeFile(
  path.join(consumer, "pnpm-workspace.yaml"),
  "packages:\n  - .\nallowBuilds:\n  esbuild: true\n",
);
await command(pnpm, ["install"], consumer);

await writeFile(
  path.join(consumer, "index.tsx"),
  `import { createRoot } from 'react-dom/client';
import { UIRoot, Button, Input } from '@ste/ui';
import '@ste/ui/styles.css';

const container = document.createElement('div');
document.body.append(container);
createRoot(container).render(<UIRoot><Input aria-label="Name" defaultValue="Clean install" /><Button>Save</Button></UIRoot>);
`,
);
await writeFile(path.join(consumer, "styles.d.ts"), 'declare module "*.css";\n');
await writeFile(
  path.join(consumer, "tsconfig.json"),
  JSON.stringify(
    {
      compilerOptions: {
        strict: true,
        jsx: "react-jsx",
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        noEmit: true,
        skipLibCheck: false,
        lib: ["ES2022", "DOM", "DOM.Iterable"],
        types: ["react", "react-dom"],
      },
      include: ["index.tsx", "styles.d.ts"],
    },
    null,
    2,
  ) + "\n",
);

const requireConsumer = createRequire(path.join(consumer, "package.json"));
const typecheck = await command(
  process.execPath,
  [requireConsumer.resolve("typescript/bin/tsc"), "-p", consumer, "--listFiles"],
  consumer,
);
const typeFiles = typecheck.stdout.split(/\r?\n/).map((name) => name.replaceAll("\\", "/"));
const publicDeclarations = typeFiles.filter((name) => /\/@ste\/ui\/dist\/index\.d\.ts$/.test(name));
if (publicDeclarations.length !== 1)
  throw new Error("The clean consumer did not resolve the installed public index.d.ts.");
if (typeFiles.some((name) => name.startsWith(workspace.replaceAll("\\", "/")))) {
  throw new Error("Type checking resolved a file from the development workspace.");
}

const esbuild = await import(pathToFileURL(requireConsumer.resolve("esbuild")));
const bundled = await esbuild.build({
  absWorkingDir: consumer,
  entryPoints: ["index.tsx"],
  outdir: "dist",
  bundle: true,
  format: "esm",
  jsx: "automatic",
  target: "es2022",
  minify: true,
  metafile: true,
  loader: { ".woff2": "file" },
  define: { "process.env.NODE_ENV": '"production"' },
});
const usedInputs = Object.entries(bundled.metafile.outputs)
  .filter(([name]) => name.endsWith(".js"))
  .flatMap(([, output]) =>
    Object.entries(output.inputs)
      .filter(([, data]) => data.bytesInOutput > 0)
      .map(([name]) => name.replaceAll("\\", "/")),
  );
const externalImports = Object.values(bundled.metafile.outputs).flatMap((output) =>
  output.imports.filter((item) => item.external),
);
if (externalImports.length)
  throw new Error(
    `The consumer bundle contains runtime external imports: ${JSON.stringify(externalImports)}`,
  );
const unusedOverlayCode = usedInputs.filter(
  (name) =>
    /(?:\/@base-ui\/react|\/dist)\/(?:dialog|select|components\/(?:dialog|select))\//.test(name) ||
    /\/dist\/components\/(?:dialog|select)\.js$/.test(name),
);
if (unusedOverlayCode.length)
  throw new Error(
    `Unused Dialog/Select code entered the minimal bundle:\n${unusedOverlayCode.join("\n")}`,
  );
if (usedInputs.some((name) => path.resolve(consumer, name).startsWith(workspace))) {
  throw new Error("The clean consumer bundle resolved a file from the development workspace.");
}

const reactRoots = new Set();
const reactDomRoots = new Set();
for (const name of usedInputs) {
  for (const [packageName, roots] of [
    ["react", reactRoots],
    ["react-dom", reactDomRoots],
  ]) {
    const marker = `/node_modules/${packageName}/`;
    const offset = `/${name}`.lastIndexOf(marker);
    if (offset >= 0) {
      const relative = `/${name}`.slice(1, offset + marker.length - 1);
      roots.add(await realpath(path.resolve(consumer, relative)));
    }
  }
}
if (reactRoots.size !== 1 || reactDomRoots.size !== 1) {
  throw new Error(
    `Expected one installed React and React DOM copy; found ${reactRoots.size} and ${reactDomRoots.size}.`,
  );
}

const cssFile = requireConsumer.resolve("@ste/ui/styles.css");
const css = await readFile(cssFile, "utf8");
const fontFiles = [];
for (const match of css.matchAll(/url\(\s*["']?([^\s)"']+)["']?\s*\)/g)) {
  const resource = match[1];
  if (/^(?:https?:|\/\/)/.test(resource))
    throw new Error(`The package references an external CSS resource: ${resource}`);
  if (resource.startsWith("data:")) continue;
  const resourcePath = path.resolve(path.dirname(cssFile), resource);
  if ((await stat(resourcePath)).size === 0) throw new Error(`Empty CSS resource: ${resourcePath}`);
  fontFiles.push(resourcePath);
}
if (!fontFiles.some((name) => name.endsWith(".woff2")))
  throw new Error("The installed package has no local WOFF2 font resource.");
const report = {
  temporary,
  tarball,
  consumerReactVersion,
  peerDependencies: uiPackage.peerDependencies,
  publicDeclarations,
  typecheck: "passed",
  javascriptBytes: Object.entries(bundled.metafile.outputs)
    .filter(([name]) => name.endsWith(".js"))
    .reduce((total, [, data]) => total + data.bytes, 0),
  usedUiModules: usedInputs.filter((name) => /\/@ste\/ui\/dist\//.test(name)),
  unusedDialogSelectCode: unusedOverlayCode,
  externalImports,
  reactCopies: [...reactRoots],
  reactDomCopies: [...reactDomRoots],
  stylesheet: cssFile,
  fonts: fontFiles,
};
await writeFile(
  path.join(consumer, "bundle-metafile.json"),
  JSON.stringify(bundled.metafile, null, 2) + "\n",
);
await mkdir(path.join(workspace, "artifacts"), { recursive: true });
await writeFile(
  path.join(workspace, "artifacts/package-verification.json"),
  JSON.stringify(report, null, 2) + "\n",
);
console.log(JSON.stringify(report, null, 2));
