import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { buildUI } from "./build.mjs";

const stylesheet = fileURLToPath(new URL("../packages/ui/src/styles/base.css", import.meta.url));
const original = await readFile(stylesheet, "utf8");
await buildUI();
const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  args: ["--no-proxy-server"],
});
const page = await browser.newPage();
try {
  await page.goto(process.env.STE_UI_DEV_URL ?? "http://127.0.0.1:5173/");
  const root = page.locator('[data-testid="a-root"]');
  await root.waitFor();
  const initialScope = await root.getAttribute("data-ste-ui");
  await writeFile(
    stylesheet,
    original +
      '\n[data-ste-ui="__SCOPE__"][data-slot="ui-root"] { outline: 3px solid rgb(1, 2, 3); }\n',
  );
  await page.waitForFunction(
    (scope) => {
      const root = document.querySelector('[data-testid="a-root"]');
      return (
        root?.getAttribute("data-ste-ui") !== scope &&
        root &&
        getComputedStyle(root).outlineColor === "rgb(1, 2, 3)"
      );
    },
    initialScope,
    { timeout: 30000 },
  );
  const updatedScope = await root.getAttribute("data-ste-ui");
  assert.notEqual(initialScope, updatedScope);
  await writeFile(stylesheet, original + "\n@layer broken { .invalid { color: red; } }\n");
  await page.locator("vite-error-overlay").waitFor({ timeout: 30000 });
  await writeFile(stylesheet, original);
  await page.waitForFunction(
    (scope) =>
      document.querySelector('[data-testid="a-root"]')?.getAttribute("data-ste-ui") === scope,
    initialScope,
    { timeout: 30000 },
  );
  assert.equal(await root.evaluate((element) => getComputedStyle(element).outlineStyle), "none");
  console.log(
    JSON.stringify({
      initialScope,
      updatedScope,
      stylesHotReload: true,
      compilerErrorRecovery: true,
    }),
  );
} finally {
  await writeFile(stylesheet, original);
  await browser.close();
}
