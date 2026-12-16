import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? "/usr/bin/chromium",
  headless: true,
});
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
  page.setDefaultTimeout(12000);
  page.setDefaultNavigationTimeout(60000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const snapshot = () => page.evaluate(() => window.frontendPreview.settingsSnapshot());
  const open = async () => {
    await page.locator('[data-action="nav-settings"]:visible').first().click();
    await button("配置导入与导出").click();
  };
  const upload = async (data) =>
    page.locator("#settings-import-file").setInputFiles({
      name: "config.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(data)),
    });
  const download = async () => {
    const pending = page.waitForEvent("download");
    await button("导出全部配置").click();
    return JSON.parse(await readFile(await (await pending).path(), "utf8"));
  };
  await page.goto(process.env.FRONTEND_URL ?? "http://127.0.0.1:18825");
  await open();
  const original = await download();
  assert.equal(original.format, "ste-memory-config");
  const initial = await snapshot();
  await upload({ format: "wrong" });
  await page.getByText("请选择 Memory 导出的全局配置文件。").waitFor();
  const file = structuredClone(original);
  file.settings.agentConnections = [
    {
      id: "a",
      name: "fixture",
      model: "test",
      baseUrl: "https://example.test",
      apiKey: "test-key",
      customHeaders: { Authorization: "Bearer test" },
    },
  ];
  file.settings.macroName = "testImport";
  await upload(file);
  await button("取消").click();
  assert.deepEqual(await snapshot(), initial);
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error("quota");
    };
  });
  await upload(file);
  await button("确认导入").click();
  await page.getByText(/无法备份当前配置/).waitFor();
  assert.deepEqual(await snapshot(), initial);
  await button("取消").click();
  await page.reload();
  await open();
  await upload(file);
  await button("确认导入").click();
  await page.getByText("已导入全部配置。").waitFor();
  const updated = await download();
  assert.deepEqual(updated.settings.agentConnections, file.settings.agentConnections);
  assert.equal(updated.settings.macroName, "testImport");
  await button("撤销上一次导入").click();
  await button("确认恢复").click();
  await page.getByText("已恢复导入前的配置。").waitFor();
  assert.deepEqual((await download()).settings, original.settings);
  await page.setViewportSize({ width: 1280, height: 850 });
  await upload(file);
  await button("确认导入").click();
  await button("撤销上一次导入").waitFor();
  await page.reload();
  await open();
  await button("清除备份").click();
  await button("撤销上一次导入").waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
  console.log("PASS settings transfer");
} finally {
  await browser.close();
}
