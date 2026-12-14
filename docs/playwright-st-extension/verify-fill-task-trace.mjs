import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";
import { assertOpaqueJumpButton } from "./jump-to-latest.mjs";

const browser = await chromium.launch({
  executablePath:
    process.env.CHROME ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true,
});
const page = await browser.newPage();
page.setDefaultTimeout(10000);
page.setDefaultNavigationTimeout(30000);
const screenshots =
  process.env.FRONTEND_SCREENSHOTS ?? "../../node_modules/.cache/frontend-preview/screenshots";
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const action = (name) => page.locator(`[data-action="${name}"]:visible`).first();
const transcript = action("task-transcript");
const retry = action("retry-current-request");
const taskId = "space-a-running-fill";
const task = () =>
  page.evaluate(
    (id) => window.frontendPreview.tasksSnapshot().fillTasks.find((item) => item.runId === id),
    taskId,
  );
const update = (changes) =>
  page.evaluate((changes) => window.frontendPreview.updateRunningFill(changes), changes);
const emit = (...events) =>
  page.evaluate(
    ({ id, events }) => {
      for (const event of events) {
        window.frontendPreview.fillTrace.onEvent(id, event);
      }
    },
    { id: taskId, events },
  );
const delta = (text, type = "text_delta") => ({
  type: "message_update",
  assistantMessageEvent: { type, delta: text },
});
const atBottom = () =>
  page.waitForFunction(() => {
    const el = document.querySelector('[data-action="task-transcript"]');
    return (
      el.scrollHeight > el.clientHeight && el.scrollHeight - el.scrollTop - el.clientHeight <= 2
    );
  });
const fits = (locator) =>
  locator.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return rect.x >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth;
  });
const reason = { from: 10, to: 11, errorMessage: "HTTP 502 · 预览模型暂不可用" };
const manual = { ...reason, mode: "manual" };
const failedTurn = {
  type: "turn_end",
  message: { role: "assistant", stopReason: "error", errorMessage: reason.errorMessage },
  toolResults: [],
};

async function verifyTrace(width, height) {
  await page.setViewportSize({ width, height });
  const url = new URL(process.env.FRONTEND_URL ?? "http://127.0.0.1:18825/");
  if (width === 320) url.searchParams.set("dark", "");
  await page.goto(url.href);
  await action("nav-tasks").click();
  const running = await task();
  await page.evaluate((running) => {
    const trace = window.frontendPreview.fillTrace;
    trace.startBatch(running, 1, 8, 9);
    trace.onEvent(running.runId, { type: "turn_start" });
  }, running);
  await emit(delta("第一批完成"));
  await page
    .getByText(/第 1\/2 批 · 第 1 轮/)
    .first()
    .waitFor();
  await action("open-task-trace").click();
  await page.getByRole("heading", { name: "执行过程", exact: true }).waitFor();
  assert.equal(await page.getByRole("tab", { name: "填表任务" }).count(), 0);
  await transcript.getByText("第一批完成", { exact: true }).waitFor();
  await page.evaluate((running) => {
    const trace = window.frontendPreview.fillTrace;
    trace.startBatch(running, 2, 10, 11);
    trace.onEvent(running.runId, { type: "turn_start" });
  }, running);
  await update({ processedCount: 2 });
  await emit(delta("核对人物表 " + "information_gap_and_locations".repeat(5), "thinking_delta"));
  await transcript.getByText("核对人物表").waitFor();
  const thinking = transcript.locator('[data-trace-segment="thinking"]');
  const title = await thinking.locator('[data-slot="trace-title"]').boundingBox();
  const body = await thinking.locator("p").boundingBox();
  assert.ok(body.y >= title.y + title.height, "thinking text starts below the title");
  assert.ok(await fits(thinking), "long thinking text wraps within the viewport");
  await emit(delta("查询爱丽丝"));
  await transcript.getByText("查询爱丽丝").waitFor();
  const tool = { toolName: "query_sql", toolCallId: "preview-sql" };
  await emit({
    type: "tool_execution_start",
    ...tool,
    args: { sql: "SELECT name FROM people" },
  });
  await transcript.locator('[data-trace-segment="tool"]').waitFor();
  await emit({
    type: "tool_execution_end",
    ...tool,
    result: { details: { rows: [{ name: "爱丽丝" }] } },
    isError: false,
  });
  assert.equal(await transcript.locator("[data-trace-batch]").count(), 2);
  assert.equal(await transcript.locator('[data-slot="trace-collapsible-trigger"]').count(), 0);
  await action("task-tool-detail").click();
  const dialog = page
    .locator('[role="alertdialog"], [role="dialog"]')
    .filter({ hasText: "SELECT name FROM people" });
  await dialog
    .getByText(/爱丽丝/)
    .first()
    .waitFor();
  assert.ok(await fits(dialog), "tool details fit the viewport");
  await dialog.getByRole("button", { name: "关闭" }).first().click();
  await dialog.waitFor({ state: "hidden" });
  const failedTool = { toolName: "mutate", toolCallId: "invalid-write" };
  const failure = "事务模式不接受 tempId，请使用返回的真实 recordId";
  await emit(
    { type: "tool_execution_start", ...failedTool, args: { tempId: "x" } },
    {
      type: "tool_execution_end",
      ...failedTool,
      isError: true,
      result: {
        content: [{ type: "text", text: failure }],
        details: {},
      },
    },
  );
  await transcript.locator('[data-action="task-tool-detail"]').last().click();
  const failureDialog = page
    .locator('[role="alertdialog"], [role="dialog"]')
    .filter({ hasText: failure });
  await failureDialog.waitFor();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value) => {
          window.copiedToolError = value;
        },
      },
    });
  });
  await failureDialog.getByRole("button", { name: "复制结果" }).click();
  await page.waitForFunction((text) => window.copiedToolError?.includes(text), failure);
  await failureDialog.getByRole("button", { name: "关闭" }).first().click();
  await failureDialog.waitFor({ state: "hidden" });
  console.log(`PASS ${width}px standalone live timeline, batches and tool details`);

  await emit({ type: "turn_start" }, delta("正在整理本次相遇的细节。\n".repeat(100)));
  await atBottom();
  await transcript.hover();
  await page.mouse.wheel(0, -500);
  await action("task-latest").waitFor();
  await assertOpaqueJumpButton(action("task-latest"));
  const reading = await transcript.evaluate((el) => el.scrollTop);
  await emit(delta("继续追加内容。".repeat(120) + "追加完毕"));
  await transcript.getByText(/追加完毕/).waitFor();
  assert.ok(Math.abs((await transcript.evaluate((el) => el.scrollTop)) - reading) <= 2);
  await action("task-latest").click();
  await atBottom();
  await action("task-latest").waitFor({ state: "hidden" });
  await emit(delta("\n恢复跟随。".repeat(80)));
  await transcript.getByText(/恢复跟随/).waitFor();
  await atBottom();
  await action("page-back").click();
  await action("open-task-trace").waitFor();
  assert.equal(await transcript.count(), 0);
  await page.waitForFunction(() => document.activeElement?.dataset.action === "open-task-trace");
  await emit(delta("后台收到的新片段"));
  await action("open-task-trace").click();
  await transcript.getByText(/后台收到的新片段/).waitFor();
  assert.ok(await fits(transcript), "transcript has no horizontal overflow");
  console.log(`PASS ${width}px scrolling, jump to latest and return during streaming`);

  await emit(failedTurn, { type: "turn_start" }, failedTurn);
  await update({
    retryState: {
      ...reason,
      mode: "automatic",
      attempt: 2,
      maxAttempts: 2,
      retryAt: Date.now() + 20000,
    },
  });
  await page
    .getByText(/2\/2 次重试/)
    .first()
    .waitFor();
  assert.equal(await retry.count(), 0);
  await emit({ type: "turn_start" }, failedTurn);
  await update({ retryState: manual });
  await retry.waitFor();
  await page
    .getByText(/预览模型暂不可用/)
    .first()
    .waitFor();
  assert.ok(await fits(action("task-trace")), "manual retry fits the task page");
  assert.ok(await fits(retry), "manual retry button is reachable");
  await page.screenshot({ path: `${screenshots}/fill-trace-${width}.png` });
  await retry.click();
  await retry.waitFor({ state: "hidden" });
  assert.equal((await task()).retryState, undefined);
  assert.equal((await task()).status, "running");
  assert.equal(await transcript.locator('[data-trace-segment="tool"]').count(), 2);
  await emit({ type: "turn_start" }, delta("再次请求模型"), failedTurn);
  await transcript.getByText("再次请求模型").waitFor();
  assert.equal(await transcript.locator('[data-trace-turn="2"]').count(), 4);
  await update({ retryState: manual });
  await retry.waitFor();
  await action("page-back").click();
  await retry.click();
  await retry.waitFor({ state: "hidden" });
  assert.equal((await task()).retryState, undefined);
  assert.equal((await task()).processedCount, 2);
  await action("open-task-trace").click();
  await transcript.getByText("第一批完成", { exact: true }).waitFor();
  await emit({ type: "turn_start" }, delta("已恢复本次请求"));
  await transcript.getByText("已恢复本次请求").waitFor();
  console.log(`PASS ${width}px automatic countdown and in-place retry from both pages`);

  if (width === 320) {
    await emit(failedTurn);
    await update({ retryState: manual });
    await retry.waitFor();
    await action("cancel-task").click();
    await page.getByRole("button", { name: "继续运行", exact: true }).click();
    assert.equal((await task()).retryState.mode, "manual");
    await action("cancel-task").click();
    await page.getByRole("button", { name: "确认取消任务", exact: true }).click();
    await retry.waitFor({ state: "hidden" });
    assert.equal((await task()).status, "interrupted");
    console.log("PASS cancelling a waiting request requires confirmation");
  } else {
    await page.evaluate(() => window.frontendPreview.queueMoreFills(100));
    await update({ phase: "saving" });
    await page.getByText("保存中", { exact: true }).waitFor();
    assert.equal(await action("cancel-task").isEnabled(), false);
    await update({ status: "succeeded", phase: undefined, processedCount: 4 });
    await page.getByText("已完成", { exact: true }).first().waitFor();
    assert.ok(await transcript.isVisible(), "completion leaves the trace open");
    await action("page-back").click();
    await page.locator(`[data-action="open-task-trace"][data-task-key="${taskId}"]`).click();
    await transcript.getByText("第一批完成", { exact: true }).waitFor();
    console.log("PASS trace survives 100 newer queued tasks and reopens from results");
    await page.evaluate(() => window.frontendPreview.switchChat("b"));
    await action("task-trace").waitFor({ state: "hidden" });
    await page.getByTestId("chat-title").filter({ hasText: "旧港" }).waitFor();
    assert.equal(await page.getByText("第一批完成").count(), 0);
    console.log("PASS save guard, completion and chat isolation");
  }
}

try {
  await mkdir(screenshots, { recursive: true });
  await verifyTrace(320, 640);
  await verifyTrace(1280, 850);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
