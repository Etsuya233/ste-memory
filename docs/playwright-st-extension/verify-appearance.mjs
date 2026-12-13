import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? "/usr/bin/chromium",
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
page.setDefaultTimeout(9000);
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const panel = page.locator("#ste-memory-app");
const button = (name) => page.getByRole("button", { name, exact: true });
const act = (action) =>
  page
    .locator('[data-action="' + action + '"]:visible')
    .first()
    .click();
const snapshot = () => page.evaluate(() => window.frontendPreview.settingsSnapshot().appearance);
const variable = (key) =>
  panel.evaluate((el, key) => getComputedStyle(el).getPropertyValue(key).trim(), key);
const choice = async (name) => {
  await button(name).click();
  assert.equal(await button(name).getAttribute("aria-pressed"), "true");
};
const menu = async (name, item) => {
  await button(name + " 的操作").click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
};
const confirm = async (name) => {
  const dialog = page.getByRole("alertdialog");
  await dialog.getByRole("button", { name, exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
};
try {
  await page.goto(process.env.FRONTEND_URL ?? "http://127.0.0.1:18825");
  await act("nav-settings");
  await act("open-settings-appearance");
  await button("默认").waitFor();
  assert.equal(await page.locator("[data-theme-choice]").count(), 6);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const cards = await page
      .locator("[data-theme-choice]")
      .evaluateAll((nodes) => nodes.map((el) => el.getBoundingClientRect().top));
    assert.equal(cards.filter((top) => top === cards[0]).length, width < 500 ? 2 : 3);
    assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth));
  }
  console.log("PASS six miniature themes and responsive grid");
  // The host can suppress native range tracks. The visible slider must be independent.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addStyleTag({
    content:
      'input[type="range"] { appearance: none !important; background: transparent !important; }',
  });
  const tracks = page.locator('[data-slot="slider-track"]');
  assert.equal(await tracks.count(), 3);
  for (const track of await tracks.all()) {
    const box = await track.boundingBox();
    assert.ok(box.width > 100 && box.height >= 6);
    assert.notEqual(
      await track.evaluate((el) => getComputedStyle(el).backgroundColor),
      "rgba(0, 0, 0, 0)",
    );
  }
  const blur = page.getByRole("slider", { name: "背景模糊" });
  const control = page.locator('[data-slot="slider-control"]').last();
  await control.scrollIntoViewIfNeeded();
  const { x, y, width, height } = await control.boundingBox();
  assert.ok(height >= 44);
  await page.touchscreen.tap(x + width / 2, y + 10);
  assert.equal(await blur.inputValue(), "12");
  await blur.press("ArrowRight");
  assert.equal(await blur.getAttribute("aria-valuetext"), "13 px");
  const thumb = await page.locator('[data-slot="slider-thumb"]').last().boundingBox();
  await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width, y + height / 2, { steps: 6 });
  await page.mouse.up();
  assert.equal((await snapshot()).changes.blur, 24);
  assert.ok(
    (await page.locator('[data-slot="slider-range"]').last().boundingBox()).width > width * 0.8,
  );
  await button("还原调整").click();
  assert.equal(await blur.inputValue(), "0");
  console.log("PASS visible slider tracks, touch, keyboard, drag and reset");
  const radius = page.getByRole("slider", { name: "圆角" });
  const nav = panel.locator('[data-slot="workbench-nav"]');
  const navRadii = () =>
    nav.getByRole("button").evaluateAll((items) =>
      items.map((item) => {
        const { width, height } = item.getBoundingClientRect();
        const limit = Math.min(width, height) / 2;
        return Math.min(parseFloat(getComputedStyle(item).borderTopLeftRadius), limit) / limit;
      }),
    );
  for (const width of [450, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await radius.fill("22");
    const baseline = await navRadii();
    await radius.fill("23");
    assert.ok((await navRadii()).every((r, i) => r >= baseline[i]));
    await radius.fill("24");
    await nav.locator('[data-action="nav-query"]').hover();
    assert.deepEqual(await navRadii(), [1, 1, 1, 1, 1]);
    await radius.fill("0");
    assert.deepEqual(await navRadii(), [0, 0, 0, 0, 0]);
    await button("还原调整").click();
  }
  console.log("PASS bottom and side navigation stay rounded through the maximum radius");
  const background = page.getByLabel("背景色", { exact: true });
  const foreground = page.getByLabel("前景色", { exact: true });
  await background.fill("#121920");
  assert.equal(await panel.getAttribute("data-tone"), "dark");
  assert.equal(await foreground.inputValue(), "#fafafa");
  await foreground.fill("#121920");
  assert.equal(await variable("--foreground"), "#ffffff");
  assert.equal(await foreground.inputValue(), "#121920");
  await button("自动调整").click();
  assert.equal(await foreground.inputValue(), "#ffffff");
  await foreground.fill("#cedff4");
  await button("切换亮暗色").click();
  assert.equal(await panel.getAttribute("data-tone"), "light");
  await button("切换亮暗色").click();
  assert.equal(await background.inputValue(), "#121920");
  assert.equal(await foreground.inputValue(), "#cedff4");
  await button("还原调整").click();
  assert.equal(await background.inputValue(), "#ffffff");
  assert.equal(await foreground.inputValue(), "#09090b");
  console.log("PASS custom background, automatic text contrast, explicit text and tone reset");
  await choice("暖纸");
  assert.equal(await panel.getAttribute("data-tone"), "light");
  await choice("墨夜");
  assert.equal(await panel.getAttribute("data-tone"), "dark");
  await button("切换亮暗色").click();
  assert.equal(await panel.getAttribute("data-tone"), "light");
  await button("切换亮暗色").click();
  assert.equal(await panel.getAttribute("data-tone"), "dark");
  console.log("PASS presets and temporary tone switch");
  await page.evaluate(() => {
    const root = document.documentElement.style;
    root.setProperty("--SmartThemeBodyColor", "rgb(224,231,239)");
    root.setProperty("--SmartThemeBlurTintColor", "rgba(26,31,40,.67)");
    root.setProperty("--SmartThemeQuoteColor", "#aadfff");
    root.setProperty("--SmartThemeBlurStrength", "8px");
    root.setProperty("--snow-accent", "#c5eaff");
  });
  await choice("跟随 ST");
  await page.waitForFunction(
    () =>
      getComputedStyle(document.querySelector("#ste-memory-app"))
        .getPropertyValue("--primary")
        .trim() === "#c5eaff",
  );
  assert.equal(await page.getByRole("slider", { name: "不透明度" }).inputValue(), "67");
  await page.evaluate(() => document.documentElement.style.removeProperty("--snow-accent"));
  await page.waitForFunction(
    () =>
      getComputedStyle(document.querySelector("#ste-memory-app"))
        .getPropertyValue("--primary")
        .trim() === "#aadfff",
  );
  console.log("PASS live ST colors, alpha and theme-specific accent fallback");
  await page.getByLabel("主题色", { exact: true }).fill("#ff9944");
  await background.fill("#182433");
  await foreground.fill("#f0f5ff");
  assert.equal(await variable("--background"), "#182433");
  assert.equal(await variable("--foreground"), "#f0f5ff");
  for (const [name, value] of [
    ["圆角", "6"],
    ["不透明度", "86"],
    ["背景模糊", "16"],
  ]) {
    await page.getByRole("slider", { name }).fill(value);
  }
  assert.deepEqual((await snapshot()).changes, {
    accent: "#ff9944",
    background: "#182433",
    foreground: "#f0f5ff",
    radius: 6,
    opacity: 86,
    blur: 16,
  });
  assert.equal(await variable("--primary"), "#ff9944");
  await button("保存为主题").evaluate((el) =>
    Promise.all(el.getAnimations().map((animation) => animation.finished)),
  );
  assert.equal(
    await button("保存为主题").evaluate((el) => getComputedStyle(el).borderRadius),
    "6px",
  );
  assert.equal(
    await page
      .locator("#ste-memory-notifications")
      .evaluate((el) => getComputedStyle(el).getPropertyValue("--primary").trim()),
    "#ff9944",
  );
  console.log("PASS live controls and independent toast surface");
  await button("保存为主题").click();
  const input = page.getByLabel("主题名称");
  await input.fill("雪境");
  await page.getByRole("alertdialog").getByRole("button", { name: "保存", exact: true }).click();
  await page.getByText("主题名称已存在", { exact: true }).waitFor();
  await input.fill("晨光");
  await confirm("保存");
  const saved = (await snapshot()).saved[0];
  assert.equal(saved.theme.blur, 16);
  assert.equal(saved.theme.foreground, "#f0f5ff");
  assert.equal(saved.theme.background, "#182433");
  await page.evaluate(() =>
    document.documentElement.style.setProperty("--SmartThemeBlurTintColor", "rgba(250,240,230,.9)"),
  );
  await choice("跟随 ST");
  assert.equal(await panel.getAttribute("data-tone"), "light");
  await choice("晨光");
  assert.equal(await panel.getAttribute("data-tone"), "dark");
  assert.equal(await variable("--primary"), "#ff9944");
  await act("nav-tasks");
  assert.equal(await variable("--foreground"), "#f0f5ff");
  assert.equal(await variable("--background"), "#182433");
  assert.equal(await variable("--primary"), "#ff9944");
  await act("nav-settings");
  if (await page.locator('[data-action="open-settings-appearance"]:visible').count()) {
    await act("open-settings-appearance");
  }
  console.log("PASS saved snapshot survives ST and navigation changes");
  await menu("晨光", "重命名");
  await input.fill("暮色");
  await confirm("保存");
  await choice("柔雾");
  const accent = await variable("--primary");
  await menu("暮色", "更新为当前外观");
  await confirm("更新");
  assert.equal((await snapshot()).saved[0].theme.accent, accent);
  await menu("暮色", "删除主题");
  await confirm("取消");
  assert.equal((await snapshot()).saved.length, 1);
  await menu("暮色", "删除主题");
  await confirm("删除");
  assert.deepEqual(await snapshot(), { active: "default", changes: {}, saved: [] });
  console.log("PASS rename, update and confirmed deletion");
  await choice("雪境");
  await page.getByRole("slider", { name: "圆角" }).fill("1");
  await button("还原调整").click();
  assert.equal(await page.getByRole("slider", { name: "圆角" }).inputValue(), "9");
  await button("恢复默认").click();
  assert.equal((await snapshot()).active, "default");
  assert.equal(await variable("--stm-field"), "");
  assert.deepEqual(errors, []);
  console.log("PASS adjustment reset, default reset and no page errors");
} finally {
  await browser.close();
}
