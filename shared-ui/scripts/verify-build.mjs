import assert from "node:assert/strict";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { buildUI, workspace } from "./build.mjs";

const sourceScope = path.join(workspace, "packages/ui/src/build-scope.ts");
const stylesheet = path.join(workspace, "packages/ui/src/styles/base.css");
const original = await readFile(stylesheet, "utf8");
const initial = await buildUI();
async function outputDigest() {
  const hash = createHash("sha256");
  for (const file of (await readdir(initial.outDir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .sort((a, b) =>
      path.join(a.parentPath, a.name).localeCompare(path.join(b.parentPath, b.name)),
    )) {
    const absolute = path.join(file.parentPath, file.name);
    hash.update(path.relative(initial.outDir, absolute));
    hash.update(await readFile(absolute));
  }
  return hash.digest("hex");
}
const firstDigest = await outputDigest();
assert.equal((await buildUI()).scopeId, initial.scopeId);
assert.equal(await outputDigest(), firstDigest);
const stableSource = await readFile(sourceScope, "utf8");
const stableCss = await readFile(path.join(initial.outDir, "styles.css"), "utf8");
try {
  for (const invalid of [
    'body:has([data-ste-ui="__SCOPE__"])',
    ':not([data-ste-ui="__SCOPE__"]) button',
    '[data-ste-ui="__SCOPE__"] + button',
  ]) {
    await writeFile(stylesheet, original + `\n${invalid} { color: red; }\n`);
    await assert.rejects(buildUI(), /Invalid scope selector|Scope cannot target a sibling/);
    assert.equal(await readFile(sourceScope, "utf8"), stableSource);
    assert.equal(await readFile(path.join(initial.outDir, "styles.css"), "utf8"), stableCss);
  }
  await writeFile(stylesheet, original + "\n@layer rejected { button { color: red; } }\n");
  await assert.rejects(buildUI(), /Layered input/);
  assert.equal(await readFile(sourceScope, "utf8"), stableSource);
  assert.equal(await readFile(path.join(initial.outDir, "styles.css"), "utf8"), stableCss);
  for (const invalid of [
    '@font-face { font-family: "unmapped-font"; src: local("Arial"); }',
    '@property --unmapped-property { syntax: "<number>"; inherits: false; initial-value: 1; }',
    '@counter-style unmapped { system: cyclic; symbols: "*"; }',
  ]) {
    await writeFile(stylesheet, original + `\n${invalid}\n`);
    await assert.rejects(buildUI(), /namespace|isolation strategy/);
    assert.equal(await readFile(sourceScope, "utf8"), stableSource);
    assert.equal(await readFile(path.join(initial.outDir, "styles.css"), "utf8"), stableCss);
  }
} finally {
  await writeFile(stylesheet, original);
}
console.log(
  JSON.stringify({
    scopeId: initial.scopeId,
    distSha256: firstDigest,
    reproducible: true,
    invalidSelectorsRejected: 3,
    unmappedGlobalResourcesRejected: 3,
    failedBuildPreservedPair: true,
  }),
);
