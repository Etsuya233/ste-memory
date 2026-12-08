import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";

const url = process.env.FRONTEND_URL ?? "http://127.0.0.1:18825";
const screenshots =
  process.env.FRONTEND_SCREENSHOTS ?? "../../node_modules/.cache/frontend-preview/screenshots";
await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({
  executablePath:
    process.env.CHROME ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
page.setDefaultTimeout(10000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const check = (name, value) => {
  assert.ok(value, name);
  console.log(`PASS ${name}`);
};
const button = (name) => page.getByRole("button", { name, exact: true });
const action = (name) => page.locator(`[data-action="${name}"]:visible`).first();
const settings = () => page.evaluate(() => window.frontendPreview.settingsSnapshot());

try {
  await page.goto(url);
  await action("nav-settings").click();
  await button("表格预设").click();

  await page
    .locator('[data-action="open-table-preset"]')
    .filter({ hasText: "剧情记忆" })
    .click();
  await page.getByText("内置结构只读", { exact: true }).waitFor();
  check(
    "builtin preset has no save bar",
    (await page.locator('[data-action="save-changes"]').count()) === 0,
  );
  check(
    "builtin preset offers copy and export",
    (await page.locator('[data-action="copy-table-preset"]').count()) === 1 &&
      (await page.locator('[data-action="export-table-preset"]').count()) === 1,
  );

  await page.locator('[data-action="toggle-preset-table"][data-table-key="items"]').click();
  await page.getByText("物品信息", { exact: true }).waitFor();
  check(
    "builtin table prompt is readable",
    (await page.getByText(/记录需持续追踪或有故事意义的物品/).count()) > 0,
  );
  check(
    "vector group members are readable",
    (await page.getByText(/参与字段：名称、持有者、当前位置、近况、描述/).count()) > 0,
  );
  await page.locator('[data-action="toggle-preset-field"][data-field-key="status"]').click();
  await page.getByText(/只保留本轮事件之后仍成立的可用性/).waitFor();
  check("builtin field prompt is readable", true);
  await page.screenshot({ path: `${screenshots}/table-preset-field-390.png` });

  await page.getByText("预设宏", { exact: true }).scrollIntoViewIfNeeded();
  check(
    "builtin macro section lists preset macros",
    (await page.locator('[data-action="toggle-preset-macro"]').count()) > 0,
  );
  await page
    .locator('[data-action="toggle-preset-macro"]')
    .filter({ hasText: "未总结纪要" })
    .first()
    .click();
  await page.getByText(/"language": "query"/).waitFor();
  check("macro expression is readable", true);
  await page.screenshot({ path: `${screenshots}/table-preset-macro-390.png` });

  await page.getByLabel("搜索预设表格和字段", { exact: true }).fill("认知现状");
  const searchTables = page.locator('[data-action="toggle-preset-table"]');
  check("search narrows tables", (await searchTables.count()) === 1);
  check("search finds information gap", (await searchTables.first().innerText()).includes("信息差"));
  await page.getByLabel("清空预设结构搜索", { exact: true }).click();
  check("clearing search restores all tables", (await searchTables.count()) === 10);

  await page.locator('[data-action="copy-table-preset"]').click();
  await page.waitForFunction(
    () => window.frontendPreview.settingsSnapshot().tablePresets.userPresets.length === 1,
  );
  check(
    "copy opens editable preset detail",
    (await page.locator('[data-action="save-changes"]').count()) === 1,
  );
  const copied = (await settings()).tablePresets.userPresets[0];
  check(
    "copy is named and keeps structure",
    copied.name === "剧情记忆 副本" &&
      copied.tables.length === 10 &&
      (copied.macros?.length ?? 0) > 0,
  );

  await page.locator('[data-action="toggle-preset-table"][data-table-key="items"]').click();
  await page.locator('[data-action="edit-preset-field"][data-field-key="name"]').click();
  await page.getByRole("heading", { name: "编辑预设字段", exact: true }).waitFor();
  await page.getByLabel("Prompt", { exact: true }).fill("物品名称的直接编辑验收。");
  await button("完成编辑").click();
  await page.getByRole("heading", { name: "表格与字段", exact: true }).waitFor();
  check(
    "direct field edit returns to detail with expanded prompt",
    (await page.getByText("物品名称的直接编辑验收。", { exact: true }).count()) === 1,
  );
  await page.locator('[data-action="save-changes"]').click();
  await page.getByText("预设已保存，不影响已有空间。", { exact: true }).waitFor();
  const savedItems = (await settings()).tablePresets.userPresets[0].tables.find(
    (table) => table.key === "items",
  );
  check(
    "direct field edit persists through preset save",
    savedItems.fields.find((field) => field.key === "name").prompt === "物品名称的直接编辑验收。",
  );

  await page.setViewportSize({ width: 320, height: 720 });
  check(
    "320px preset detail has no horizontal overflow",
    await page
      .locator("#ste-memory-app")
      .evaluate((element) => element.scrollWidth <= element.clientWidth),
  );
  await page.screenshot({ path: `${screenshots}/table-preset-detail-320.png` });
  await action("page-back").click();
  await page.locator('[data-action="create-blank-table-preset"]').click();
  await page.waitForFunction(
    () => window.frontendPreview.settingsSnapshot().tablePresets.userPresets.length === 2,
  );
  await page.getByText("尚未添加表格", { exact: true }).waitFor();
  check("blank preset opens an empty editable detail", true);
  await action("page-back").click();
  await page.getByRole("button", { name: "预设操作：新建预设", exact: true }).click();
  await page.locator('[data-action="delete-table-preset"]:visible').click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "删除预设", exact: true })
    .click();
  await page.waitForFunction(
    () => window.frontendPreview.settingsSnapshot().tablePresets.userPresets.length === 1,
  );
  check("row menu deletes a user preset", true);
  await page.getByRole("button", { name: "预设操作：剧情记忆 副本", exact: true }).click();
  await page.locator('[data-action="default-table-preset"]:visible').click();
  await page.waitForFunction(
    (id) => window.frontendPreview.settingsSnapshot().tablePresets.defaultPresetId === id,
    copied.id,
  );
  check(
    "row menu sets the new space default",
    (await settings()).tablePresets.defaultPresetId === copied.id,
  );
  check("no browser exceptions", errors.length === 0);
} finally {
  if (errors.length) {
    console.error(errors);
  }
  await browser.close();
}
