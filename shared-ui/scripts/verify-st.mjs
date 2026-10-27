import assert from "node:assert/strict";
import path from "node:path";
import {
  check,
  interactions,
  launch,
  mountConsumers,
  overlappingConsumers,
  output,
  report,
  routeFixtures,
  verifyFixtureBuilds,
} from "./verify-browser.mjs";

const url = process.env.ST_URL ?? "http://127.0.0.1:8000";
await verifyFixtureBuilds();
const browser = await launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1000 },
    reducedMotion: "reduce",
  });
  const pageErrors = [],
    fixtureRequests = [];
  page.on("pageerror", (error) =>
    pageErrors.push({
      message: error.message,
      fixture: String(error.stack).includes("__ste_ui_fixture__"),
    }),
  );
  page.on("requestfailed", (request) => {
    if (request.url().includes("/__ste_ui_fixture__/"))
      fixtureRequests.push({
        path: new URL(request.url()).pathname,
        error: request.failure()?.errorText,
      });
  });
  page.on("response", (response) => {
    if (response.url().includes("/__ste_ui_fixture__/") && response.status() >= 400)
      fixtureRequests.push({ path: new URL(response.url()).pathname, status: response.status() });
  });
  await routeFixtures(page);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90000 });
  await page.waitForFunction(
    () => typeof window.SillyTavern?.getContext === "function",
    undefined,
    { timeout: 90000 },
  );
  await page.waitForFunction(
    async () => {
      const { loader } = await import("/scripts/action-loader.js");
      return !loader.active().some((handle) => handle.slug === "app-init");
    },
    undefined,
    { timeout: 90000 },
  );
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  const host = await page.evaluate(async () => {
    const response = await fetch("/version");
    const version = await response.json();
    return {
      version,
      theme: document.body.className,
      background: getComputedStyle(document.body).backgroundColor,
    };
  });
  const baselineErrorCount = pageErrors.length;
  await mountConsumers(page, { host: true });
  await check("真实ST官方Popup原生dialog承载双独立消费者", async () => {
    assert.equal(await page.locator("dialog.popup[open] #ste-ui-fixtures").count(), 1);
    return host;
  });
  await page.screenshot({ path: path.join(output, "st-native-popup.png"), fullPage: true });
  await overlappingConsumers(page, true);
  await interactions(page, true);
  await page.evaluate(async () => {
    window.__uiFixtures.b.unmount();
    await window.__uiHostPopup.completeCancelled();
  });
  await check("卸载后宿主Popup正常关闭", async () => {
    await page.waitForFunction(() => !window.__uiHostPopup.dlg.isConnected);
    assert.equal(await page.evaluate(() => window.__uiHostPopup.dlg.open), false);
    return { otherOpenHostDialogs: await page.locator("dialog.popup[open]").count() };
  });
  await check("fixture没有pageerror或资源加载失败", () => {
    assert.deepEqual(
      pageErrors.filter((error) => error.fixture),
      [],
    );
    assert.deepEqual(fixtureRequests, []);
    return {
      baselineHostPageErrors: baselineErrorCount,
      laterUnrelatedHostPageErrors: pageErrors
        .slice(baselineErrorCount)
        .filter((error) => !error.fixture).length,
    };
  });
  report("st.json", { browser: browser.version(), host });
} catch (error) {
  report("st.json", { browser: browser.version(), error: String(error) });
  throw error;
} finally {
  await browser.close();
}
