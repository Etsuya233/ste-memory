import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { buildUpstreamProof, proofOutput, workspace } from "./build-upstream-proof.mjs";
import { createProofServer, proofAssets, assetType } from "./serve-upstream-proof.mjs";
import { launch, check, report, output } from "./verify-browser.mjs";

const sourceFiles = ["button", "input", "dialog"].map((name) =>
  path.join(workspace, `packages/ui/upstream/base-luma/${name}.tsx`),
);
const fingerprint = async () =>
  Promise.all(
    sourceFiles.map(async (file) =>
      createHash("sha256")
        .update(await readFile(file))
        .digest("hex"),
    ),
  );
const before = await fingerprint();
const manifest = await buildUpstreamProof();
await check("构建直接使用上游源码，构建前后源码字节不变", async () => {
  assert.deepEqual(await fingerprint(), before);
  for (const id of ["a", "b"]) {
    const metafile = JSON.parse(
      await readFile(path.join(proofOutput, `${id}.metafile.json`), "utf8"),
    );
    const inputs = Object.keys(metafile.inputs).map((name) => name.replaceAll("\\", "/"));
    for (const component of ["button", "input", "dialog"])
      assert(inputs.some((name) => name.endsWith(`/upstream/base-luma/${component}.tsx`)));
    assert(!inputs.some((name) => /\/src\/components\/(button|input|dialog)\.tsx$/.test(name)));
    assert(inputs.some((name) => name.endsWith("/upstream-preservation/dialog-adapter.tsx")));
    assert.equal(
      inputs.filter((name) => /\/react\/cjs\/react\.production\.js$/.test(name)).length,
      1,
    );
    assert(Object.values(metafile.outputs).every((file) => file.imports.length === 0));
  }
  return { fingerprints: before, builds: manifest.builds, candidates: manifest.candidates.length };
});

const server = createProofServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await launch();
const errors = [];
const hostDiagnostics = [];
function observe(page, host = false) {
  page.on("pageerror", (error) => {
    const target =
      !host || String(error.stack).includes("/__ste_upstream__/") ? errors : hostDiagnostics;
    target.push(error.message);
  });
  page.on("requestfailed", (request) => {
    const pathname = new URL(request.url()).pathname;
    const target = !host || pathname.startsWith("/__ste_upstream__/") ? errors : hostDiagnostics;
    target.push(`${pathname}: ${request.failure()?.errorText}`);
  });
}
async function ready(page) {
  await page.getByTestId("a-primary").waitFor();
  await page.evaluate(() => document.fonts.ready);
}
async function snapshot(page, id, names) {
  const values = {};
  for (const name of names)
    values[name] = await page.getByTestId(`${id}-${name}`).evaluate((node) => {
      const style = getComputedStyle(node);
      return Object.fromEntries(
        [
          "height",
          "width",
          "borderRadius",
          "padding",
          "fontFamily",
          "fontSize",
          "fontWeight",
          "lineHeight",
          "backgroundColor",
          "color",
          "boxShadow",
          "borderColor",
          "opacity",
        ].map((key) => [key, style[key]]),
      );
    });
  return values;
}
async function focusInside(page, id) {
  await page.waitForFunction(
    (id) =>
      document.querySelector(`[data-testid="${id}-dialog"]`)?.contains(document.activeElement),
    id,
    { timeout: 1000 },
  );
}
async function interactions(page, host) {
  await check(`${host ? "ST" : "普通页面"}任意值工具类自动编译与局部变量映射`, async () => {
    const otherRootColor = await page
      .getByTestId("b-primary")
      .evaluate((node) => getComputedStyle(node).backgroundColor);
    assert.equal(
      await page.getByTestId("a-arbitrary").evaluate((node) => getComputedStyle(node).height),
      "53px",
    );
    assert.equal(
      await page.getByTestId("a-arbitrary").evaluate((node) => getComputedStyle(node).borderRadius),
      "13px",
    );
    await page.evaluate(() =>
      window.__proofInstances.a.overrides({
        light: {
          fontFamily: "monospace",
          radius: "12px",
          colors: {
            primary: { background: "rgb(12, 34, 56)", foreground: "rgb(245, 246, 247)" },
            surface: { background: "rgb(223, 235, 247)", foreground: "rgb(17, 27, 37)" },
          },
        },
      }),
    );
    await page.waitForFunction(
      () =>
        getComputedStyle(document.querySelector('[data-testid="a-primary"]')).backgroundColor ===
        "rgb(12, 34, 56)",
    );
    assert.equal(
      await page.getByTestId("a-primary").evaluate((node) => getComputedStyle(node).color),
      "rgb(245, 246, 247)",
    );
    assert.equal(
      await page
        .getByTestId("b-primary")
        .evaluate((node) => getComputedStyle(node).backgroundColor),
      otherRootColor,
    );
  });
  await check(`${host ? "ST" : "普通页面"}原始Dialog挂载、主题、焦点和Escape`, async () => {
    await page.getByTestId("a-input").fill("切换后保留");
    await page.getByTestId("a-trigger").click();
    await page.getByTestId("a-dialog").waitFor();
    assert.equal(
      await page.getByTestId("a-dialog").evaluate((node) => getComputedStyle(node).fontFamily),
      "monospace",
    );
    assert.equal(
      await page.getByTestId("a-dialog").evaluate((node) => getComputedStyle(node).borderRadius),
      "31.2px",
    );
    assert.equal(
      await page.getByTestId("a-dialog").evaluate((node) => getComputedStyle(node).backgroundColor),
      "rgb(223, 235, 247)",
    );
    await page.getByTestId("a-dialog-input").fill("弹窗未保存草稿");
    const element = await page.getByTestId("a-dialog").elementHandle();
    await page.evaluate(() => window.__proofInstances.a.tone("dark"));
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="a-dialog"]').closest("[data-ste-ui]").dataset.tone ===
        "dark",
    );
    assert(
      await page.getByTestId("a-dialog").evaluate((node, previous) => node === previous, element),
    );
    assert.equal(await page.getByTestId("a-dialog-input").inputValue(), "弹窗未保存草稿");
    if (host)
      assert(
        await page
          .getByTestId("a-dialog")
          .evaluate((node) => node.closest("dialog.popup[open]") === window.__proofHost.dlg),
      );
    for (let index = 0; index < 6; index++) {
      await page.keyboard.press("Tab");
      await focusInside(page, "a");
    }
    await page.keyboard.press("Escape");
    await page.getByTestId("a-dialog").waitFor({ state: "hidden" });
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("data-testid") === "a-trigger",
    );
    assert.equal(await page.getByTestId("a-input").inputValue(), "切换后保留");
    if (host) assert(await page.evaluate(() => window.__proofHost.dlg.open));
  });
  await check(`${host ? "ST" : "普通页面"}双bundle模态交接和卸载清理`, async () => {
    const initial = await page.evaluate(() => ({
      overflow: document.body.style.overflow,
      html: document.documentElement.style.overflow,
    }));
    await page.evaluate(() => window.__proofInstances.a.dialog(true));
    await page.getByTestId("a-dialog").waitFor();
    await page.evaluate(() => window.__proofInstances.b.dialog(true));
    await page.getByTestId("b-dialog").waitFor();
    await page.keyboard.press("Tab");
    await focusInside(page, "b");
    await page.keyboard.press("Escape");
    await page.getByTestId("b-dialog").waitFor({ state: "hidden" });
    assert(await page.getByTestId("a-dialog").isVisible());
    await page.evaluate(() => window.__proofInstances.a.unmount());
    await page.getByTestId("a-dialog").waitFor({ state: "detached" });
    await page.waitForFunction(
      (initial) =>
        document.body.style.overflow === initial.overflow &&
        document.documentElement.style.overflow === initial.html,
      initial,
    );
    assert(await page.getByTestId("b-root").isVisible());
  });
}

try {
  const reference = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
    reducedMotion: "reduce",
  });
  observe(reference);
  await reference.goto(`${url}/?reference`);
  await ready(reference);
  const referenceStates = {};
  for (const state of ["default", "hover", "focus", "dark"]) {
    if (state === "hover") await reference.getByTestId("a-primary").hover();
    if (state === "focus") await reference.getByTestId("a-primary").focus();
    if (state === "dark") {
      await reference.evaluate(() => window.__proofInstances.a.tone("dark"));
      await reference.waitForFunction(
        () => document.querySelector('[data-testid="a-root"]').dataset.tone === "dark",
      );
    }
    referenceStates[state] = await snapshot(reference, "a", [
      "primary",
      "secondary",
      "outline",
      "danger",
      "disabled",
      "small",
      "input",
      "arbitrary",
    ]);
    await reference.mouse.move(0, 0);
    await reference.getByTestId("a-primary").evaluate((node) => node.blur());
  }
  await reference.evaluate(() => window.__proofInstances.a.tone("light"));
  await reference.getByTestId("a-trigger").click();
  await reference.getByTestId("a-dialog").waitFor();
  referenceStates.dialog = await snapshot(reference, "a", ["dialog", "dialog-input"]);
  await reference.close();
  const orderSnapshots = [];
  for (const reverse of [false, true]) {
    const page = await browser.newPage({
      viewport: { width: 1400, height: 1000 },
      reducedMotion: "reduce",
    });
    observe(page);
    await page.goto(reverse ? `${url}/?reverse` : url);
    await ready(page);
    await check(`原始样式对照与${reverse ? "反" : "正"}序隔离`, async () => {
      assert.equal(
        await page
          .getByTestId("a-primary")
          .evaluate((node) => getComputedStyle(node).borderBottomWidth),
        "2px",
      );
      assert.equal(
        await page
          .getByTestId("b-primary")
          .evaluate((node) => getComputedStyle(node).borderBottomWidth),
        "4px",
      );
      const actual = {};
      for (const state of ["default", "hover", "focus", "dark"]) {
        if (state === "hover") await page.getByTestId("a-primary").hover();
        if (state === "focus") await page.getByTestId("a-primary").focus();
        if (state === "dark") {
          await page.evaluate(() => window.__proofInstances.a.tone("dark"));
          await page.waitForFunction(
            () => document.querySelector('[data-testid="a-root"]').dataset.tone === "dark",
          );
        }
        actual[state] = await snapshot(page, "a", [
          "primary",
          "secondary",
          "outline",
          "danger",
          "disabled",
          "small",
          "input",
          "arbitrary",
        ]);
        await page.mouse.move(0, 0);
        await page.getByTestId("a-primary").evaluate((node) => node.blur());
      }
      await page.evaluate(() => window.__proofInstances.a.tone("light"));
      await page.getByTestId("a-trigger").click();
      await page.getByTestId("a-dialog").waitFor();
      actual.dialog = await snapshot(page, "a", ["dialog", "dialog-input"]);
      assert.deepEqual(actual, referenceStates);
      orderSnapshots.push(actual);
      await page.keyboard.press("Escape");
      await page.getByTestId("a-dialog").waitFor({ state: "hidden" });
      const outside = await page.locator("#host-control").evaluate((node) => ({
        shadow: getComputedStyle(node).textShadow,
        radius: getComputedStyle(node).borderRadius,
      }));
      assert.equal(outside.radius, "0px");
      assert(outside.shadow.includes("rgb(255, 0, 0)"));
      return { referenceMatched: true, outside, componentStates: Object.keys(actual) };
    });
    await page.screenshot({
      path: path.join(output, `upstream-${reverse ? "reverse" : "forward"}.png`),
      fullPage: true,
    });
    await interactions(page, false);
    await page.close();
  }
  assert.deepEqual(orderSnapshots[0], orderSnapshots[1]);
  await check("常规动画使用隔离后的keyframe并正常完成", async () => {
    const animated = await browser.newPage({
      viewport: { width: 1400, height: 1000 },
      reducedMotion: "no-preference",
    });
    observe(animated);
    await animated.goto(url);
    await ready(animated);
    await animated.getByTestId("a-trigger").click();
    await animated.getByTestId("a-dialog").waitFor();
    const animation = await animated.getByTestId("a-dialog").evaluate(async (node) => {
      const name = getComputedStyle(node).animationName;
      await Promise.all(node.getAnimations().map((animation) => animation.finished));
      return {
        name,
        opacity: getComputedStyle(node).opacity,
        scope: node.closest("[data-ste-ui]").getAttribute("data-ste-ui"),
      };
    });
    assert(animation.name.includes(animation.scope));
    assert.equal(animation.opacity, "1");
    await animated.close();
    return animation;
  });
  const st = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
    reducedMotion: "reduce",
  });
  observe(st, true);
  await st.route("**/__ste_upstream__/**", async (route) => {
    const name = new URL(route.request().url()).pathname.split("/__ste_upstream__/")[1];
    assert(proofAssets.includes(name) && name !== "reference.css");
    await route.fulfill({
      body: await readFile(path.join(proofOutput, name)),
      contentType: assetType(name),
    });
  });
  await st.goto(process.env.ST_URL ?? "http://127.0.0.1:8000", {
    waitUntil: "domcontentloaded",
    timeout: 90000,
  });
  await st.waitForFunction(
    async () => {
      const { loader } = await import("/scripts/action-loader.js");
      return (
        typeof window.SillyTavern?.getContext === "function" &&
        !loader.active().some((item) => item.slug === "app-init")
      );
    },
    undefined,
    { timeout: 90000 },
  );
  const host = await st.evaluate(async () => (await fetch("/version")).json());
  await st.evaluate(async () => {
    for (const id of ["a", "b"]) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = `/__ste_upstream__/${id}.css`;
      const ready = new Promise((resolve, reject) => {
        link.onload = resolve;
        link.onerror = reject;
      });
      document.head.append(link);
      await ready;
    }
    const holder = document.createElement("div");
    const { Popup, POPUP_TYPE } = await import("/scripts/popup.js");
    window.__proofHost = new Popup(holder, POPUP_TYPE.TEXT, "", {
      wide: true,
      okButton: "关闭宿主",
    });
    void window.__proofHost.show();
    window.__proofInstances = {};
    for (const id of ["a", "b"]) {
      const container = document.createElement("div");
      holder.append(container);
      const module = await import(`/__ste_upstream__/${id}.js`);
      window.__proofInstances[id] = module.mount(container, id, window.__proofHost.dlg);
    }
  });
  await ready(st);
  await check("真实ST中的原始组件尺寸与浮层不受宿主覆盖", async () => {
    assert.equal(
      await st.getByTestId("a-primary").evaluate((node) => getComputedStyle(node).height),
      "36px",
    );
    assert.equal(
      await st.getByTestId("a-primary").evaluate((node) => getComputedStyle(node).borderRadius),
      "26px",
    );
    await st.getByTestId("a-trigger").click();
    await st.getByTestId("a-dialog").waitFor();
    assert.equal(
      await st.getByTestId("a-dialog").evaluate((node) => getComputedStyle(node).padding),
      "24px",
    );
    await st.screenshot({ path: path.join(output, "upstream-st-dialog.png"), fullPage: true });
    await st.keyboard.press("Escape");
    await st.getByTestId("a-dialog").waitFor({ state: "hidden" });
    return host;
  });
  await interactions(st, true);
  await st.evaluate(async () => {
    window.__proofInstances.b.unmount();
    await window.__proofHost.completeCancelled();
  });
  await st.waitForFunction(() => !window.__proofHost.dlg.isConnected);
  await check("原始源码保持且验证组件无脚本/资源错误", async () => {
    assert.deepEqual(await fingerprint(), before);
    assert.deepEqual(errors, []);
  });
  await writeFile(
    path.join(output, "upstream-reference-styles.json"),
    JSON.stringify(referenceStates, null, 2),
  );
  report("upstream-proof.json", {
    browser: browser.version(),
    host,
    builds: manifest.builds,
    hostDiagnostics,
  });
} catch (error) {
  report("upstream-proof.json", { browser: browser.version(), error: String(error) });
  throw error;
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
