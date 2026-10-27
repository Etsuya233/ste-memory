import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "node:http";

export const workspace = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
export const output =
  process.env.STE_UI_OUTPUT ?? path.join(tmpdir(), `ste-ui-acceptance-${Date.now()}`);
mkdirSync(output, { recursive: true });
export const checks = [];
export async function check(name, action) {
  try {
    const detail = await action();
    checks.push({ name, passed: true, detail });
    console.log(`PASS ${name}`);
  } catch (error) {
    checks.push({ name, passed: false, error: String(error) });
    throw error;
  }
}

export async function launch() {
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH ?? "playwright-core");
  const executablePath =
    process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
  assert(existsSync(executablePath), "Set CHROME to the browser executable");
  return chromium.launch({
    executablePath,
    headless: true,
    args: ["--no-proxy-server"],
    env: {
      ...process.env,
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      ALL_PROXY: "",
      http_proxy: "",
      https_proxy: "",
      all_proxy: "",
    },
  });
}

export async function verifyFixtureBuilds() {
  await check("两个独立bundle均包含React、ReactDOM和BaseUI且无外部imports", () => {
    const details = [];
    for (const id of ["a", "b"]) {
      const meta = JSON.parse(
        readFileSync(path.join(workspace, ".acceptance", `${id}.metafile.json`), "utf8"),
      );
      const inputs = Object.keys(meta.inputs);
      assert.equal(
        inputs.filter((name) =>
          /\/react\/cjs\/react\.(production|development)\.js$/.test(name.replaceAll("\\", "/")),
        ).length,
        1,
        `Consumer ${id} must contain exactly one React runtime`,
      );
      for (const dependency of ["react/cjs", "react-dom/cjs", "@base-ui/react"]) {
        assert(
          inputs.some((name) => name.replaceAll("\\", "/").includes(dependency)),
          `Consumer ${id} missing bundled ${dependency}`,
        );
      }
      assert(
        Object.values(meta.outputs).every((file) => file.imports.length === 0),
        `Consumer ${id} has external runtime imports`,
      );
      details.push({
        consumer: id,
        modules: inputs.length,
        bytes: Object.values(meta.outputs).reduce((sum, file) => sum + file.bytes, 0),
      });
    }
    return details;
  });
}

export async function routeFixtures(page) {
  await page.route("**/__ste_ui_fixture__/**", async (route) => {
    const name = new URL(route.request().url()).pathname.split("/__ste_ui_fixture__/")[1];
    assert(
      [
        "a.js",
        "b.js",
        "a.css",
        "b.css",
        "fonts/geist-latin-wght-normal.woff2",
        "fonts/inter-latin-wght-normal.woff2",
      ].includes(name),
      `Unexpected fixture ${name}`,
    );
    await route.fulfill({
      body: readFileSync(path.join(workspace, ".acceptance", name)),
      contentType: name.endsWith(".woff2")
        ? "font/woff2"
        : name.endsWith(".js")
          ? "text/javascript"
          : "text/css",
    });
  });
}

export async function mountConsumers(page, { reverse = false, host = false } = {}) {
  await page.evaluate(
    async ({ reverse, host }) => {
      for (const id of reverse ? ["b", "a"] : ["a", "b"]) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = `/__ste_ui_fixture__/${id}.css`;
        const loaded = new Promise((resolve, reject) => {
          link.onload = resolve;
          link.onerror = reject;
        });
        document.head.append(link);
        await loaded;
      }
      const holder = document.createElement("div");
      holder.id = "ste-ui-fixtures";
      holder.style.cssText =
        "display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;text-align:left";
      if (host) {
        const { Popup, POPUP_TYPE } = await import("/scripts/popup.js");
        window.__uiHostPopup = new Popup(holder, POPUP_TYPE.TEXT, "", {
          wide: true,
          animation: "none",
          okButton: "关闭宿主",
        });
        void window.__uiHostPopup.show();
      } else document.body.append(holder);
      window.__uiFixtures = {};
      for (const id of ["a", "b"]) {
        const container = document.createElement("div");
        holder.append(container);
        const module = await import(`/__ste_ui_fixture__/${id}.js`);
        window.__uiFixtures[id] = module.mount(
          container,
          id,
          host ? window.__uiHostPopup.dlg : undefined,
        );
      }
    },
    { reverse, host },
  );
  await page.getByTestId("b-input").waitFor();
  await page.evaluate(() => document.fonts.ready);
}

// ST updates theme custom properties independently of modal state. Base UI's
// scroll lock changes ordinary inline properties (overflow, size, gutter, etc.).
async function snapshotPageStyles(page, host) {
  return page.evaluate((host) => {
    const snapshot = (element) =>
      host
        ? Object.fromEntries(
            [...element.style]
              .filter((name) => !name.startsWith("--"))
              .sort()
              .map((name) => [
                name,
                [element.style.getPropertyValue(name), element.style.getPropertyPriority(name)],
              ]),
          )
        : element.style.cssText;
    return { body: snapshot(document.body), html: snapshot(document.documentElement) };
  }, host);
}

async function assertPageStylesRestored(page, before, host) {
  try {
    await page.waitForFunction(
      ({ before, host }) => {
        const snapshot = (element) =>
          host
            ? Object.fromEntries(
                [...element.style]
                  .filter((name) => !name.startsWith("--"))
                  .sort()
                  .map((name) => [
                    name,
                    [element.style.getPropertyValue(name), element.style.getPropertyPriority(name)],
                  ]),
              )
            : element.style.cssText;
        return (
          JSON.stringify({
            body: snapshot(document.body),
            html: snapshot(document.documentElement),
          }) === JSON.stringify(before)
        );
      },
      { before, host },
      { timeout: 15000 },
    );
  } catch (error) {
    const after = await snapshotPageStyles(page, host);
    throw new Error(`Modal styles were not restored: ${JSON.stringify({ before, after })}`, {
      cause: error,
    });
  }
}

async function assertFocusInside(page, dialogId) {
  // Base UI's focus guards redirect focus on the next animation frame.
  await page.waitForFunction(
    (id) => {
      const dialog = document.querySelector(`[data-testid="${id}"]`);
      return dialog?.contains(document.activeElement);
    },
    dialogId,
    { timeout: 1000 },
  );
}

export async function interactions(page, host = false) {
  const initialBodyStyle = await snapshotPageStyles(page, host);
  await check("同页独立主题与宿主样式隔离", async () => {
    const roots = await page.locator('[data-testid$="-root"]').evaluateAll((nodes) =>
      nodes.map((n) => ({
        scope: n.dataset.steUi,
        appearance: n.dataset.appearance,
        tone: n.dataset.tone,
      })),
    );
    assert.equal(roots.length, 2);
    assert.notEqual(roots[0].scope, roots[1].scope);
    assert.equal(roots[0].appearance, "luma");
    assert.equal(roots[1].tone, "dark");
    const fonts = await page.evaluate(() =>
      Array.from(document.fonts).map((font) => ({ family: font.family, status: font.status })),
    );
    assert.equal(
      fonts.filter((font) => font.family.includes(roots[0].scope) && font.status === "loaded")
        .length,
      1,
      "Luma scoped local Inter font did not load",
    );
    const reset = await page.evaluate(() => {
      const input = getComputedStyle(document.querySelector('[data-testid="a-input"]'));
      const label = getComputedStyle(document.querySelector('label[for="a-input"]'));
      return {
        inputShadow: input.textShadow,
        inputFont: input.fontFamily,
        labelMargin: label.margin,
        labelShadow: label.textShadow,
      };
    });
    assert.equal(reset.inputShadow, "none");
    assert(reset.inputFont.includes(roots[0].scope));
    assert.equal(reset.labelMargin, "0px");
    assert.equal(reset.labelShadow, "none");
    return roots;
  });
  await check("未指定appearance默认Luma，Nova与iOS26仍保留各自尺寸", async () => {
    const measurements = {};
    for (const [appearance, height, radius, font] of [
      ["luma", "36px", "26px", "-inter"],
      ["nova", "32px", "8px", "-geist"],
      ["ios26", "44px", "12px", "Segoe UI"],
    ]) {
      await page.evaluate(
        (appearance) => window.__uiFixtures.a.theme(appearance, "light"),
        appearance,
      );
      await page.waitForFunction(
        (appearance) =>
          document.querySelector('[data-testid="a-root"]').dataset.appearance === appearance,
        appearance,
      );
      const styles = await page.getByTestId("a-primary").evaluate((node) => {
        const style = getComputedStyle(node);
        return { height: style.height, radius: style.borderRadius, font: style.fontFamily };
      });
      assert.equal(styles.height, height);
      assert.equal(styles.radius, radius);
      // iOS selects the platform font; the shipped presets select local fonts.
      if (appearance !== "ios26") assert(styles.font.includes(font));
      measurements[appearance] = styles;
    }
    await page.evaluate(() => window.__uiFixtures.a.theme("luma", "light"));
    await page.waitForFunction(
      () => document.querySelector('[data-testid="a-root"]').dataset.appearance === "luma",
    );
    await page.getByTestId("a-dialog-trigger").click();
    await page.getByTestId("a-select").click();
    await page.getByTestId("a-options").waitFor();
    const light = await page.getByTestId("a-dialog").evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        radius: style.borderRadius,
        padding: style.padding,
        font: style.fontFamily,
        background: style.backgroundColor,
      };
    });
    assert.equal(light.radius, "26px");
    assert.equal(light.padding, "24px");
    assert(light.font.includes("-inter"));
    assert.equal(
      await page.getByTestId("a-options").evaluate((node) => getComputedStyle(node).borderRadius),
      "22px",
    );
    await page.evaluate(() => window.__uiFixtures.a.theme("luma", "dark"));
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="a-options"]').closest("[data-ste-ui]").dataset
          .tone === "dark",
    );
    assert.notEqual(
      await page.getByTestId("a-dialog").evaluate((node) => getComputedStyle(node).backgroundColor),
      light.background,
    );
    assert(await page.getByTestId("a-options").isVisible());
    await page.keyboard.press("Escape");
    await page.getByTestId("a-options").waitFor({ state: "hidden" });
    await page.keyboard.press("Escape");
    await page.getByTestId("a-dialog").waitFor({ state: "hidden" });
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("data-testid") === "a-dialog-trigger",
    );
    return measurements;
  });
  await check("主题更新保留输入值、元素与焦点", async () => {
    await page.getByTestId("a-input").fill("主题切换保留中文");
    await page.getByTestId("a-input").evaluate((n) => {
      window.__uiInput = n;
      n.focus();
    });
    await page.evaluate(() => window.__uiFixtures.a.theme("ios26", "dark"));
    await page.waitForFunction(
      () => document.querySelector('[data-testid="a-root"]').dataset.tone === "dark",
    );
    assert(
      await page
        .getByTestId("a-input")
        .evaluate((n) => n === window.__uiInput && n === document.activeElement),
    );
    assert.equal(await page.getByTestId("a-input").inputValue(), "主题切换保留中文");
  });
  await check("Dialog → Select 保留展开状态并同步portal主题", async () => {
    await page.getByTestId("a-dialog-trigger").click();
    await page.getByTestId("a-dialog").waitFor();
    await page.getByTestId("a-select").click();
    await page.getByTestId("a-options").waitFor();
    await page.evaluate(() => window.__uiFixtures.a.theme("nova", "light"));
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="a-options"]').closest("[data-ste-ui]").dataset
          .tone === "light",
    );
    if (host)
      assert(
        await page.getByTestId("a-options").evaluate((n) => !!n.closest("dialog.popup[open]")),
      );
    return page.getByTestId("a-options").evaluate((n) => ({
      scope: n.closest("[data-ste-ui]").dataset.steUi,
      tone: n.closest("[data-ste-ui]").dataset.tone,
    }));
  });
  if (host)
    await page.screenshot({ path: path.join(output, "st-dialog-select.png"), fullPage: true });
  await check("公开themeOverrides同步内容根和Dialog/Select实际样式", async () => {
    await page.evaluate(() =>
      window.__uiFixtures.a.overrides({
        light: {
          fontFamily: "monospace",
          radius: "12px",
          colors: {
            page: { background: "rgb(231, 237, 245)", foreground: "rgb(21, 31, 41)" },
            surface: { background: "rgb(223, 235, 247)", foreground: "rgb(17, 27, 37)" },
            primary: { background: "rgb(20, 70, 130)", foreground: "rgb(255, 255, 255)" },
            focusRing: "rgb(140, 50, 180)",
          },
        },
      }),
    );
    await page.waitForFunction(() =>
      getComputedStyle(document.querySelector('[data-testid="a-root"]')).fontFamily.includes(
        "monospace",
      ),
    );
    const styles = await page.evaluate(() =>
      Object.fromEntries(
        ["a-root", "a-primary", "a-dialog", "a-options"].map((id) => {
          const s = getComputedStyle(document.querySelector(`[data-testid="${id}"]`));
          return [
            id,
            {
              background: s.backgroundColor,
              color: s.color,
              font: s.fontFamily,
              radius: s.borderRadius,
            },
          ];
        }),
      ),
    );
    assert.equal(styles["a-root"].background, "rgb(231, 237, 245)");
    assert.equal(styles["a-primary"].background, "rgb(20, 70, 130)");
    for (const id of ["a-dialog", "a-options"]) {
      assert.equal(styles[id].background, "rgb(223, 235, 247)");
      assert(styles[id].font.includes("monospace"));
      assert.equal(styles[id].radius, id === "a-dialog" ? "16.8px" : "9.6px");
    }
    await page.evaluate(() => window.__uiFixtures.a.overrides({}));
    return styles;
  });
  await check("Select受控选择Beta更新label，禁用项不可选择", async () => {
    const disabled = page.getByRole("option", { name: "禁用项", exact: true });
    assert.equal(await disabled.getAttribute("aria-disabled"), "true");
    await page.getByRole("option", { name: "第二项 Beta", exact: true }).click();
    await page.getByTestId("a-options").waitFor({ state: "hidden" });
    assert((await page.getByTestId("a-select").innerText()).includes("第二项 Beta"));
    assert((await page.getByTestId("a-root").innerText()).includes("选择：beta"));
    await page.getByTestId("a-select").click();
    await page.getByTestId("a-options").waitFor();
  });
  await check("Escape依次关闭Select和Dialog，焦点恢复到触发器", async () => {
    await page.keyboard.press("Escape");
    await page.getByTestId("a-options").waitFor({ state: "hidden" });
    assert(await page.getByTestId("a-dialog").isVisible());
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("data-testid") === "a-select",
    );
    await page.keyboard.press("Tab");
    await assertFocusInside(page, "a-dialog");
    await page.keyboard.press("Escape");
    await page.getByTestId("a-dialog").waitFor({ state: "hidden" });
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("data-testid") === "a-dialog-trigger",
    );
    if (host)
      assert(
        await page.evaluate(
          () => window.__uiHostPopup.dlg.open && window.__uiHostPopup.dlg.isConnected,
        ),
      );
  });
  await check("两个独立依赖副本的模态交接、Tab与滚动锁释放", async () => {
    await page.getByTestId("b-dialog-trigger").click();
    await page.getByTestId("b-dialog").waitFor();
    const lock = await snapshotPageStyles(page, host);
    if (host) {
      assert(
        await page.evaluate(
          () =>
            /hidden|clip/.test(getComputedStyle(document.body).overflowY) ||
            /hidden|clip/.test(getComputedStyle(document.documentElement).overflowY),
        ),
        "The host modal scroll lock was lost",
      );
    } else
      assert.notDeepEqual(lock, initialBodyStyle, "Opening a modal must acquire the scroll lock");
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      await assertFocusInside(page, "b-dialog");
    }
    await page.getByTestId("b-dialog-close").click();
    await page.getByTestId("b-dialog").waitFor({ state: "hidden" });
    await assertPageStylesRestored(page, initialBodyStyle, host);
    return lock;
  });
  await check("打开浮层时卸载root清理portal与滚动锁", async () => {
    await page.getByTestId("a-dialog-trigger").click();
    await page.getByTestId("a-select").click();
    await page.getByTestId("a-options").waitFor();
    await page.evaluate(() => window.__uiFixtures.a.unmount());
    await page.getByTestId("a-dialog").waitFor({ state: "detached" });
    await page.getByTestId("a-options").waitFor({ state: "detached" });
    await assertPageStylesRestored(page, initialBodyStyle, host);
    assert(await page.getByTestId("b-root").isVisible());
  });
}

export async function overlappingConsumers(page, host = false) {
  await check("独立React/BaseUI副本重叠Dialog的焦点与滚动锁", async () => {
    const initialStyle = await snapshotPageStyles(page, host);
    await page.evaluate(() => window.__uiFixtures.a.dialog(true));
    await page.getByTestId("a-dialog").waitFor();
    await page.evaluate(() => window.__uiFixtures.b.dialog(true));
    await page.getByTestId("b-dialog").waitFor();
    await page.keyboard.press("Tab");
    await assertFocusInside(page, "b-dialog");
    await page.keyboard.press("Escape");
    await page.getByTestId("b-dialog").waitFor({ state: "hidden" });
    assert(
      await page.getByTestId("a-dialog").isVisible(),
      "Escape also closed the underlying independent dialog",
    );
    if (host) {
      assert(
        await page.evaluate(
          () =>
            /hidden|clip/.test(getComputedStyle(document.body).overflowY) ||
            /hidden|clip/.test(getComputedStyle(document.documentElement).overflowY),
        ),
        "Underlying host dialog lost its scroll lock",
      );
    } else
      assert.notDeepEqual(
        await snapshotPageStyles(page, host),
        initialStyle,
        "Underlying dialog lost its scroll lock",
      );
    await page.evaluate(() => window.__uiFixtures.a.dialog(false));
    await page.getByTestId("a-dialog").waitFor({ state: "hidden" });
    await assertPageStylesRestored(page, initialStyle, host);
  });
}

export function report(filename, data) {
  writeFileSync(path.join(output, filename), JSON.stringify({ ...data, checks }, null, 2), "utf8");
  console.log(`Report: ${path.join(output, filename)}`);
}

async function run() {
  await verifyFixtureBuilds();
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html;charset=utf-8");
    response.end(
      '<!doctype html><html><head><style>body{margin:0;padding:24px;background:#ddd}button,input{font-family:serif;text-shadow:1px 1px red;border-radius:0}label{margin:24px;color:purple}</style></head><body><button id="host-control">Host control</button></body></html>',
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await launch();
  try {
    const styleSnapshots = [];
    for (const reverse of [false, true]) {
      const page = await browser.newPage({
        viewport: { width: 1400, height: 1000 },
        reducedMotion: "reduce",
      });
      await routeFixtures(page);
      const errors = [];
      page.on("pageerror", (error) => {
        errors.push(error.message);
        console.error(`PAGEERROR ${error.message}`);
      });
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      const hostBefore = await page.locator("#host-control").evaluate((n) => ({
        color: getComputedStyle(n).color,
        radius: getComputedStyle(n).borderRadius,
      }));
      await mountConsumers(page, { reverse });
      await check(`双版本${reverse ? "反" : "正"}序加载保持各自样式输入差异`, async () => {
        assert.equal(
          await page
            .getByTestId("a-primary")
            .evaluate((n) => getComputedStyle(n).borderBottomWidth),
          "2px",
        );
        assert.equal(
          await page
            .getByTestId("b-primary")
            .evaluate((n) => getComputedStyle(n).borderBottomWidth),
          "4px",
        );
      });
      await check(`双版本CSS${reverse ? "反" : "正"}序：根外宿主样式保持`, async () => {
        assert.deepEqual(
          await page.locator("#host-control").evaluate((n) => ({
            color: getComputedStyle(n).color,
            radius: getComputedStyle(n).borderRadius,
          })),
          hostBefore,
        );
      });
      const snapshot = {};
      for (const id of ["a", "b"]) {
        for (const state of ["default", "hover", "focus"]) {
          if (state === "hover") await page.getByTestId(`${id}-primary`).hover();
          if (state === "focus") await page.getByTestId(`${id}-input`).focus();
          snapshot[`${id}-${state}`] = await page
            .locator(`[data-testid^="${id}-"]`)
            .evaluateAll((nodes) =>
              nodes
                .filter((n) => ["button", "input"].includes(n.localName))
                .map((n) => {
                  const s = getComputedStyle(n);
                  return {
                    slot: n.getAttribute("data-slot"),
                    disabled: n.hasAttribute("disabled"),
                    background: s.backgroundColor,
                    color: s.color,
                    height: s.height,
                    width: s.width,
                    radius: s.borderRadius,
                    borderBottom: s.borderBottomWidth,
                    font: s.fontFamily,
                    shadow: s.boxShadow,
                    outline: s.outline,
                    transform: s.transform,
                    animation: s.animationName,
                  };
                }),
            );
          await page.mouse.move(0, 0);
          await page.getByTestId(`${id}-input`).evaluate((n) => n.blur());
        }
        await page.getByTestId(`${id}-dialog-trigger`).click();
        await page.getByTestId(`${id}-select`).click();
        await page.getByTestId(`${id}-options`).waitFor();
        snapshot[`${id}-overlays`] = await page
          .locator(
            `[data-testid="${id}-dialog"],[data-testid="${id}-select"],[data-testid="${id}-options"]`,
          )
          .evaluateAll((nodes) =>
            nodes.map((n) => {
              const s = getComputedStyle(n);
              return {
                slot: n.getAttribute("data-slot"),
                background: s.backgroundColor,
                color: s.color,
                radius: s.borderRadius,
                font: s.fontFamily,
                height: s.height,
                transform: s.transform,
                animation: s.animationName,
              };
            }),
          );
        await page.keyboard.press("Escape");
        await page.getByTestId(`${id}-options`).waitFor({ state: "hidden" });
        await page.keyboard.press("Escape");
        await page.getByTestId(`${id}-dialog`).waitFor({ state: "hidden" });
      }
      styleSnapshots.push(snapshot);
      await page.screenshot({
        path: path.join(output, `browser-${reverse ? "reverse" : "forward"}.png`),
        fullPage: true,
      });
      await overlappingConsumers(page);
      await interactions(page);
      assert.deepEqual(errors, []);
      await page.close();
    }
    await check("双版本正反CSS加载顺序不改变computedStyle", () => {
      assert.deepEqual(styleSnapshots[0], styleSnapshots[1]);
      return styleSnapshots;
    });
    report("browser.json", { browser: browser.version() });
  } catch (error) {
    report("browser.json", { browser: browser.version(), error: String(error) });
    throw error;
  } finally {
    await browser.close();
    server.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
