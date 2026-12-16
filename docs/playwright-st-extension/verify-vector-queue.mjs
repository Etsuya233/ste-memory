import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";

const browser = await chromium.launch({
  executablePath:
    process.env.CHROME ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true,
});
const errors = [];
const screenshots =
  process.env.FRONTEND_SCREENSHOTS ?? "../../node_modules/.cache/frontend-preview/screenshots";
await mkdir(screenshots, { recursive: true });
try {
  for (const width of [320, 390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(8000);
    page.setDefaultNavigationTimeout(45000);
    const button = (name) => page.getByRole("button", { name, exact: true });
    const row = (id) => page.locator('[data-vector-task="' + id + '"]');
    const snapshot = () => page.evaluate(() => window.frontendPreview.tasksSnapshot().vectorTasks);
    const checkWidth = async () =>
      assert.equal(
        await page.evaluate(() => {
          const root = document.querySelector('[aria-label="本机全部对话"]');
          if (!root) {
            throw Error("queue not visible");
          }
          for (let node = root; node; node = node.parentElement) {
            if (node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0) {
              return node.tagName + " " + node.className;
            }
          }
          return "";
        }),
        "",
      );
    await page.goto(process.env.FRONTEND_URL ?? "http://127.0.0.1:18825");
    await page.locator('[data-action="nav-tasks"]').click();
    await page.getByRole("tab", { name: "向量任务" }).click();
    await button("全部任务").waitFor();
    await page.evaluate(async () => {
      const app = window.frontendPreview;
      await app.seedSearch();
      const tasks = app.tasksSnapshot().vectorTasks;
      const sample = (space, status) =>
        tasks.find((task) => task.id === space + "-vector-" + status);
      const make = (base, n, status) =>
        Array.from({ length: n }, (_, i) => ({
          ...base,
          id: status + "-" + i,
          recordId: status + "-record-" + i,
          recordDisplayText: "记录 " + i,
          status,
          createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString(),
        }));
      const failed = sample("space-a", "failed");
      await app.setVectorTasks([
        ...make(sample("space-b", "queued"), 67, "queued"),
        ...make(failed, 7, "failed"),
        ...make(failed, 3, "obsolete"),
        ...make(failed, 1, "cancelled"),
      ]);
    });
    await button("等待中 67").waitFor();
    await button("失败 7").waitFor();
    await checkWidth();
    await page.screenshot({ path: screenshots + "/vector-home-" + width + ".png" });
    await button("等待中 67").click();
    await button("全选 67 项").waitFor();
    await row("queued-0").getByRole("checkbox").click();
    await button("下一页").click();
    await row("queued-20").getByRole("checkbox").click();
    await button("取消选中（2）").click();
    await button("确认取消任务").click();
    await button("等待中 65").waitFor();
    assert.equal((await snapshot()).filter((task) => task.status === "cancelled").length, 3);
    await button("失败 7").click();
    await row("failed-0").getByRole("button", { name: "重试", exact: true }).click();
    await button("失败 6").waitFor();
    await button("等待中 66").waitFor();
    await page.getByText("本次重试", { exact: true }).waitFor();
    await row("failed-0").waitFor({ state: "hidden" });
    for (const status of ["running", "succeeded"]) {
      await page.evaluate(async (status) => {
        const app = window.frontendPreview;
        const tasks = app.tasksSnapshot().vectorTasks;
        const retry = tasks.find((t) => t.retryOf === "failed-0");
        retry.status = status;
        retry.startedAt = new Date().toISOString();
        if (status === "succeeded") {
          retry.endedAt = retry.startedAt;
        }
        await app.setVectorTasks(tasks);
      }, status);
      await page
        .getByText(
          status === "running" ? /记录 0 · 全部字段 · 运行中/ : /记录 0 · 全部字段 · 索引已就绪/,
        )
        .waitFor();
    }
    await button("等待中 65").waitFor();
    await button("失败 6").waitFor();
    await checkWidth();
    await page.screenshot({ path: screenshots + "/vector-result-" + width + ".png" });
    await button("查看历史").click();
    await row("failed-0").waitFor();
    await row("failed-0-retry").waitFor();
    assert.equal(
      await row("failed-0").getByRole("button", { name: "重试", exact: true }).count(),
      0,
    );
    await button("清空历史").click();
    await page.getByRole("alertdialog").getByRole("button", { name: "清空历史" }).click();
    await page.getByText("暂无任务历史", { exact: true }).waitFor();
    await button("失败 6").waitFor();
    await button("等待中 65").waitFor();
    await button("失败 6").click();
    for (const id of ["failed-1", "failed-2"]) {
      await row(id).getByRole("button", { name: "重试", exact: true }).click();
      await row(id).waitFor({ state: "hidden" });
    }
    await page.evaluate(async () => {
      const app = window.frontendPreview;
      const tasks = app.tasksSnapshot().vectorTasks;
      tasks.find((task) => task.retryOf === "failed-1").status = "succeeded";
      await app.setVectorTasks(tasks);
    });
    await page.getByText("已就绪 1 项", { exact: true }).click();
    await page.getByText(/记录 1 · 全部字段 · 索引已就绪/).waitFor();
    await page.getByText("已排队 1 项", { exact: true }).waitFor();
    await button("等待中 66").click();
    await row("queued-1").getByRole("checkbox").click();
    await button("取消选中（1）").click();
    await page.evaluate(async () => {
      const app = window.frontendPreview;
      const tasks = app.tasksSnapshot().vectorTasks;
      tasks.find((task) => task.id === "queued-1").status = "succeeded";
      await app.setVectorTasks(tasks);
    });
    await page.locator('[aria-label="等待中 65"]').waitFor({ state: "attached" });
    assert.match(await page.getByRole("alertdialog").innerText(), /1 个向量任务，涉及 1 个对话/);
    console.log(
      "PASS",
      width,
      "px · 67 waiting, cross-page cancellation, retry tracking under filter and history isolation",
    );
    await page.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
