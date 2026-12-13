import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({
  executablePath:
    process.env.CHROME ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 320, height: 568 } });
const errors = [];
const failures = [];
page.on("pageerror", (error) => errors.push(error.message));

const action = (name) => page.locator('[data-action="' + name + '"]').first();
const button = (name) => page.getByRole("button", { name, exact: true });
const field = (name) => page.getByLabel(name, { exact: true });
const viewports = [
  { width: 320, height: 568 },
  { width: 1024, height: 600 },
];

async function openSettings(section) {
  await page.goto(process.env.FRONTEND_URL ?? "http://127.0.0.1:18825");
  await action("nav-settings").click();
  await action("open-settings-" + section).click();
}

async function verifyWheelToBottom(sectionTitle, target) {
  const heading = page.getByRole("heading", { name: sectionTitle, exact: true });
  const content = page.locator("section").filter({ has: heading }).locator("..");
  await target.waitFor({ state: "attached" });
  for (const viewport of viewports) {
    const label = sectionTitle + " at " + viewport.width + "x" + viewport.height;
    await page.setViewportSize(viewport);
    await content.evaluate((element) => {
      element.scrollTop = 0;
    });
    const distance = await content.evaluate(
      (element) => element.scrollHeight - element.clientHeight,
    );
    if (distance <= 0) {
      failures.push(label + " has no scrollable overflow");
      continue;
    }

    const bounds = await content.boundingBox();
    assert.ok(bounds, label + " scroll area is rendered");
    await page.mouse.move(bounds.x + 5, bounds.y + bounds.height / 2);
    await page.mouse.wheel(0, distance + 100);
    await page.waitForFunction(
      (element) => element.scrollTop >= element.scrollHeight - element.clientHeight - 1,
      await content.elementHandle(),
    );

    const reachable = await target.evaluate((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      const hit = document.elementFromPoint(x + width / 2, y + height / 2);
      return element.contains(hit);
    });
    if (!reachable) {
      failures.push(label + " clips the last control");
    } else {
      console.log("PASS " + label + " reaches the last control by wheel");
    }
  }
}

try {
  await openSettings("connections");
  const connections = page.locator('[data-action="edit-connection"]');
  for (let index = 1; index <= 8; index++) {
    await action("create-connection").click();
    await field("名称").fill("滚动验收连接 " + index);
    await field("API 地址（Base URL）").fill(
      "https://gateway.example.test/openai/workspaces/team/api/v1",
    );
    await field("模型名称").fill("preview-chat");
    await action("save-changes").click();
    await connections.nth(index - 1).waitFor({ state: "attached" });
  }
  await verifyWheelToBottom("独立连接", connections.last());

  await openSettings("cleaning");
  const rules = page.locator('[data-action="edit-cleaning-rule"]');
  for (let index = 1; index <= 7; index++) {
    const name = "滚动验收规则 " + index;
    await action("create-cleaning-rule").click();
    await field("规则名称").fill(name);
    await button("添加排除标签").click();
    await field("排除标签 1 开始").fill("<think>");
    await field("排除标签 1 结束").fill("</think>");
    await action("save-changes").click();
    await rules.filter({ hasText: name }).waitFor({ state: "attached" });
  }
  await verifyWheelToBottom("共享规则", rules.last());

  await openSettings("table-presets");
  const presets = page.locator('[data-action="open-table-preset"]');
  await presets.filter({ hasText: "剧情记忆" }).click();
  await action("open-preset-update").click();
  await action("compare-preset-update").click();
  const choices = page.getByRole("checkbox", { name: /^选择 / });
  await verifyWheelToBottom("差异", choices.last());

  await openSettings("table-presets");
  await button("将当前表结构另存为预设").click();
  await field("预设名称").fill("滚动验收预设");
  await action("save-changes").click();
  await presets.filter({ hasText: "滚动验收预设" }).click();
  await button("管理表格结构").click();
  await page
    .locator('[data-action="open-preset-structure-table"]')
    .filter({ hasText: "人物" })
    .first()
    .click();
  await verifyWheelToBottom("显示与索引", button("编辑向量分组"));

  assert.deepEqual(errors, [], "no browser exceptions");
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
