import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? "/usr/bin/chromium",
  headless: true,
});
const page = await browser.newPage({
  viewport: { width: 320, height: 740 },
  acceptDownloads: true,
});
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
page.setDefaultTimeout(10000);
const button = (name) => page.getByRole("button", { name, exact: true });
const label = (name) => page.getByLabel(name, { exact: true });
const card = (name) => page.getByText(name, { exact: true }).locator("xpath=../..");
const check = (name, value) => {
  assert.ok(value, name);
  console.log(`PASS ${name}`);
};
const points = () => page.evaluate(() => window.frontendPreview.checkpoints.service.list());
async function savePoint(name) {
  await label("回溯点名称（可留空）").fill(name);
  await button("保存当前状态").click();
  await page.getByText(name, { exact: true }).waitFor();
  await button("保存当前状态").waitFor({ state: "visible" });
  await page.waitForFunction(() => !document.querySelector("#checkpoint-name")?.disabled);
}
async function switchChat(key) {
  await label("预览对话").selectOption(key);
  await page.waitForFunction(
    (key) =>
      window.frontendPreview.workspace
        .getSnapshot()
        .context?.chatKey.includes(key === "a" ? "bookshop" : "harbour"),
    key,
  );
}
try {
  await page.goto(process.env.FRONTEND_URL ?? "http://127.0.0.1:18825");
  await page.locator('[data-action="nav-settings"]:visible').click();
  await button("记忆回溯").click();
  check(
    "revision history setting is present",
    (await page.getByRole("switch", { name: "保存修订历史", exact: true }).count()) === 1,
  );
  check(
    "manual editing trigger is absent",
    (await page.getByText("手动编辑后也保存回溯点", { exact: true }).count()) === 0,
  );
  await savePoint("省略修订");
  const first = (await points()).find((point) => point.entry.label === "省略修订");
  check(
    "new point omits revision history by default",
    first && !first.entry.includesRevisionHistory,
  );
  check(
    "compressed point decodes without archived revisions",
    await page.evaluate(
      async (id) =>
        (await window.frontendPreview.checkpoints.service.preview(id)).snapshot.history.length ===
        0,
      first.entry.id,
    ),
  );

  await label("保存间隔（楼层）").fill("2");
  await page.getByRole("switch", { name: "保存修订历史", exact: true }).click();
  await label("聊天文件最多保留").fill("1");
  await label("本机保留份数").fill("3");
  await button("保存").click();
  await page.waitForFunction(
    () =>
      window.frontendPreview.settingsSnapshot().checkpoints.includeRevisionHistory &&
      window.frontendPreview.settingsSnapshot().checkpoints.chatRetention === 1,
  );
  await savePoint("包含修订");
  await savePoint("最近存档");
  const retained = await points();
  check(
    "local and file retention are independent",
    retained.length === 3 &&
      retained.filter((point) => point.locations.includes("chat")).length === 1,
  );
  check(
    "older point retains its original revision flag",
    !retained.find((point) => point.entry.id === first.entry.id).entry.includesRevisionHistory,
  );
  check(
    "new revision flag is captured",
    retained.find((point) => point.entry.label === "包含修订").entry.includesRevisionHistory,
  );
  check(
    "older file-evicted point remains local",
    retained.find((point) => point.entry.id === first.entry.id).locations.join() === "local",
  );

  await card("包含修订").getByRole("button", { name: "改名", exact: true }).click();
  await label("名称").fill("改名存档");
  await button("保存名称").click();
  await page.getByText("改名存档", { exact: true }).waitFor();
  const download = page.waitForEvent("download");
  await card("改名存档").getByRole("button", { name: "导出", exact: true }).click();
  const exported = JSON.parse(await readFile(await (await download).path(), "utf8"));
  check(
    "checkpoint exports an ordinary space backup",
    exported.data.spaces.length === 1 && Array.isArray(exported.data.spaces[0].records),
  );

  await page.evaluate(() => window.frontendPreview.checkpoints.failNextLocal());
  await label("回溯点名称（可留空）").fill("单边失败");
  await button("保存当前状态").click();
  await button("重试同一回溯点").waitFor();
  check("local quota failure is visible", (await page.getByText(/本机存储配额不足/).count()) > 0);
  await button("重试同一回溯点").click();
  await button("重试同一回溯点").waitFor({ state: "hidden" });
  const retried = await points();
  check(
    "retry keeps one point and applies local retention",
    retried.length === 3 &&
      retried.filter((point) => point.entry.label === "单边失败").length === 1,
  );

  await card("改名存档").getByRole("button", { name: "查看并恢复", exact: true }).click();
  await page.getByRole("alertdialog").waitFor();
  await page.evaluate(() => window.frontendPreview.checkpoints.setMessages(39));
  await button("恢复记忆").click();
  await page.getByRole("alertdialog").waitFor({ state: "hidden" });
  check("message changes do not block an explicit checkpoint restore", true);
  check(
    "checkpoint management has no chat consistency controls",
    (await page.getByText(/依赖前缀|记忆待校准|不适用于当前对话/).count()) === 0,
  );
  await page.evaluate(() => window.frontendPreview.checkpoints.setMessages(40));

  await page.evaluate(() => window.frontendPreview.changeRecord());
  const changedRevisions = await page.evaluate(() =>
    window.frontendPreview
      .snapshot()
      .map((record) => record.revisionId)
      .filter((id) => id.startsWith("external-")),
  );
  check("active record changed before restore", changedRevisions.length > 0);
  const beforeFailedRestore = await page.evaluate(() =>
    JSON.stringify(window.frontendPreview.snapshot()),
  );
  await page.evaluate(() => window.frontendPreview.checkpoints.failNextRestore());
  await card("改名存档").getByRole("button", { name: "查看并恢复", exact: true }).click();
  await button("恢复记忆").click();
  await page.getByText("预览模拟：恢复失败", { exact: false }).waitFor();
  check(
    "failed restore reports the error and preserves active memory",
    await page.evaluate(
      (before) => JSON.stringify(window.frontendPreview.snapshot()) === before,
      beforeFailedRestore,
    ),
  );
  await page.getByRole("alertdialog").getByRole("button", { name: "取消", exact: true }).click();
  await card("改名存档").getByRole("button", { name: "查看并恢复", exact: true }).click();
  await button("恢复记忆").click();
  await page.getByRole("alertdialog").waitFor({ state: "hidden" });
  check(
    "confirmed restore replaces the changed active record",
    await page.evaluate(
      (revisions) =>
        !window.frontendPreview.snapshot().some((record) => revisions.includes(record.revisionId)),
      changedRevisions,
    ),
  );

  await switchChat("b");
  await page.getByText("没有可用回溯点", { exact: true }).waitFor();
  check("another chat cannot see the previous chat's points", (await points()).length === 0);
  await switchChat("a");
  await page.getByText("改名存档", { exact: true }).waitFor();
  const beforeDelete = await page.evaluate(() => JSON.stringify(window.frontendPreview.snapshot()));
  await card("改名存档").getByRole("button", { name: "删除", exact: true }).click();
  await button("删除回溯点").click();
  await page.getByText("改名存档", { exact: true }).waitFor({ state: "hidden" });
  check(
    "delete removes both copies without replacing active records",
    !(await points()).some((point) => point.entry.label === "改名存档") &&
      (await page.evaluate(
        (before) => JSON.stringify(window.frontendPreview.snapshot()) === before,
        beforeDelete,
      )),
  );

  check(
    "320px page has no horizontal overflow",
    await page
      .locator("#ste-memory-app")
      .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
  );
  const directory =
    process.env.FRONTEND_SCREENSHOTS ?? "../../node_modules/.cache/checkpoints-browser";
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: `${directory}/checkpoints-320.png` });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: `${directory}/checkpoints-desktop.png` });

  const activeBeforeClear = await page.evaluate(() =>
    JSON.stringify(window.frontendPreview.snapshot()),
  );
  await label("聊天文件最多保留").fill("0");
  await label("本机保留份数").fill("0");
  await button("保存").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "取消", exact: true }).click();
  check(
    "cancel zero-retention confirmation keeps the previous settings",
    await page.evaluate(
      () => window.frontendPreview.settingsSnapshot().checkpoints.localRetention === 3,
    ),
  );
  await button("保存").click();
  await button("保存并清理").click();
  await page.getByRole("alertdialog").waitFor({ state: "hidden" });
  await page.waitForFunction(
    async () => (await window.frontendPreview.checkpoints.service.list()).length === 0,
  );
  check(
    "zero retention clears both histories",
    await page.evaluate(
      () => window.frontendPreview.checkpoints.state().catalog.entries.length === 0,
    ),
  );
  check(
    "clearing history preserves active memory",
    await page.evaluate(
      (before) => JSON.stringify(window.frontendPreview.snapshot()) === before,
      activeBeforeClear,
    ),
  );
  check("no browser exceptions", errors.length === 0);
} finally {
  await browser.close();
}
