import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemorySpaceId } from "../../../features/memory/index.ts";
import type { RecordsContext } from "../records-workspace.ts";
import { resolveFillRange, TasksWorkspace, type TasksServices } from "./tasks-workspace.ts";
import type { FillTaskView } from "../../../features/fill-tasks/fill-task.ts";
import type { VectorTask } from "../../../features/vector-index/types.ts";
import { MemoryCommitPersistenceError } from "../../../features/memory/index.ts";
import { DEFAULT_SETTINGS } from "../../../features/settings/plugin-settings.ts";
const a: RecordsContext = { chatKey: "a", spaceId: "a" as MemorySpaceId, title: "A" };
const b: RecordsContext = { chatKey: "b", spaceId: "b" as MemorySpaceId, title: "B" };
function setup() {
  const services: TasksServices = {
    tasks: {
      pendingTasks: vi.fn().mockResolvedValue([]),
      recentTasks: vi.fn().mockResolvedValue([]),
      ledgerStatuses: vi.fn().mockResolvedValue([]),
      markFloorStatuses: vi.fn(),
      submit: vi.fn(),
      submitInit: vi.fn(),
      cancel: vi.fn(),
      retryCurrentRequest: vi.fn(),
    },
    trace: { get: vi.fn(), subscribe: vi.fn(), runIds: vi.fn().mockReturnValue([]) },
    retryFillTaskManually: vi.fn(),
    vector: {
      listTasks: vi
        .fn()
        .mockResolvedValue({ items: [], total: 0, running: 0, queued: 0, blocked: 0 }),
      queueBlock: vi.fn().mockReturnValue(null),
      resumeConnection: vi.fn(),
      cancelMany: vi.fn(),
      retry: vi.fn(),
    },
    clearVectorHistory: vi.fn(),
    vectorCoverage: vi.fn(),
    settings: {
      read: vi.fn(() => DEFAULT_SETTINGS),
      setVectorQueuePaused: vi.fn(),
    },
    chatConfig: {
      readCleaningSelection: vi.fn(),
      writeCleaningSelection: vi.fn(),
      readAgentPresetOverride: vi.fn(),
      writeAgentPresetOverride: vi.fn(),
    },
    assertContext: vi.fn(),
    messageCount: vi.fn(() => 10),
  };
  const workspace = new TasksWorkspace(services);
  workspace.setContext(a);
  return { services, workspace };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function retrySetup() {
  const { workspace, services } = setup();
  const items = ["one", "two"].map(
    (id) =>
      ({
        id,
        memorySpaceId: a.spaceId,
        recordId: id,
        status: "failed",
        createdAt: "2026-11-01",
      }) as VectorTask,
  );
  vi.mocked(services.vector.listTasks).mockResolvedValue({
    items,
    total: 2,
    queued: 0,
    blocked: 0,
    running: 0,
  });
  workspace.openVector();
  await workspace.refresh();
  const retry = vi.mocked(services.vector.retry).mockImplementation(async (id) => ({
    created: 1,
    reused: 0,
    promoted: 0,
    skipped: 0,
    taskId: id + "-new",
  }));
  return { workspace, items, retry };
}
describe("TasksWorkspace", () => {
  it("区分首次读取失败和空队列，轮询失败时保留上次读取的任务", async () => {
    const { workspace, services } = setup();
    const list = vi.mocked(services.vector.listTasks);
    list.mockRejectedValueOnce(new Error("读取失败"));
    workspace.openVector();
    const loading = workspace.refresh();
    expect(workspace.getSnapshot().vectorsLoaded).toBe(false);
    await loading;
    expect(workspace.getSnapshot()).toMatchObject({ vectorsLoaded: false, loadError: "读取失败" });
    await workspace.refresh();
    expect(workspace.getSnapshot()).toMatchObject({
      vectorsLoaded: true,
      loadError: null,
      vectors: [],
    });
    const task = {
      id: "wait",
      memorySpaceId: a.spaceId,
      recordId: "r",
      status: "queued",
      createdAt: "2026-11-01",
    } as VectorTask;
    list.mockResolvedValueOnce({ items: [task], total: 1, queued: 1, running: 0, blocked: 0 });
    await workspace.refresh();
    list.mockRejectedValueOnce(new Error("读取失败"));
    await workspace.refresh();
    expect(workspace.getSnapshot()).toMatchObject({
      vectorsLoaded: true,
      vectors: [{ id: "wait" }],
      loadError: "读取失败",
    });
  });
  it("连续点击不同失败项，保留前一次仍在执行的反馈直到完成", async () => {
    const { workspace, items } = await retrySetup();
    await workspace.vectorAction(["one"], "retry");
    const first = { ...items[0]!, id: "one-new", status: "running" as const };
    items[0] = first;
    await workspace.refresh();
    await workspace.vectorAction(["two"], "retry");
    items[0] = { ...first, status: "succeeded" };
    items[1] = { ...items[1]!, id: "two-new", status: "queued" };
    await workspace.refresh();
    expect(workspace.getSnapshot().vectorFeedback).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "one-new", status: "succeeded" }),
        expect.objectContaining({ id: "two-new", status: "queued" }),
      ]),
    );
  });
  it("同一次批量重试只在首次入队时恢复连接", async () => {
    const { workspace, retry } = await retrySetup();
    await workspace.vectorAction(["one", "two"], "retry");
    expect(retry.mock.calls).toEqual([
      ["one", { resumeConnection: true }],
      ["two", { resumeConnection: false }],
    ]);
  });
  it("单项检查失败或对话标题刷新时继续提交后续项", async () => {
    const { workspace, retry } = await retrySetup();
    retry.mockRejectedValueOnce(new Error("单项失败"));
    const pending = workspace.vectorAction(["one", "two"], "retry");
    workspace.setContext({ ...a, title: "A2" });
    await pending;
    expect(workspace.getSnapshot().vectorFeedback).toMatchObject([
      { status: "failed" },
      { status: "queued" },
    ]);
    expect(retry).toHaveBeenLastCalledWith("two", { resumeConnection: true });
  });
  it("批量重试切到 B 又回到 A，不再提交旧批次剩余项，可以发起新操作", async () => {
    const { workspace, retry } = await retrySetup();
    const pending = workspace.vectorAction(["one", "two"], "retry");
    workspace.setContext(b);
    workspace.setContext(a);
    await pending;
    expect(retry).toHaveBeenCalledTimes(1);
    expect(workspace.getSnapshot().busy).toBe(false);
    workspace.openVector();
    await workspace.refresh();
    await workspace.vectorAction(["two"], "retry");
    expect(retry).toHaveBeenCalledTimes(2);
  });
  it("轮询已经换成新执行时仍按用户确认的原 ID 取消", async () => {
    const { workspace, services } = setup();
    workspace.openVector();
    await workspace.refresh();
    await workspace.vectorAction(["original"], "cancel");
    expect(services.vector.cancelMany).toHaveBeenCalledWith(["original"]);
  });
  it("向量队列展示本机所有对话，允许跨对话取消，重试只限当前对话", async () => {
    const { workspace, services } = setup();
    await workspace.refresh();
    expect(services.vector.listTasks).not.toHaveBeenCalled();
    const rows = Array.from(
      { length: 67 },
      (_, index) =>
        ({
          id: "other-" + index,
          memorySpaceId: b.spaceId,
          recordId: "r" + index,
          status: "queued",
          createdAt: "2026-10-01",
        }) as VectorTask,
    );
    const failed = { ...rows[0]!, memorySpaceId: a.spaceId, id: "mine", status: "failed" as const };
    vi.mocked(services.vector.listTasks).mockResolvedValue({
      items: [...rows, failed],
      total: 68,
      queued: 67,
      running: 0,
      blocked: 0,
    });
    workspace.openVector();
    await workspace.refresh();
    expect(workspace.getSnapshot().vectors).toHaveLength(68);
    expect((await workspace.vectorAction(["other-0"], "retry")).ok).toBe(false);
    expect(services.vector.retry).not.toHaveBeenCalled();
    await workspace.vectorAction(["other-0", "other-60"], "cancel");
    expect(services.vector.cancelMany).toHaveBeenCalledWith(["other-0", "other-60"]);
    vi.mocked(services.vector.retry).mockResolvedValue({
      created: 0,
      reused: 0,
      promoted: 0,
      skipped: 1,
      reason: "unavailable",
    });
    await workspace.vectorAction(["mine"], "retry");
    expect(workspace.getSnapshot().vectorFeedback[0]?.message).toContain("未发送请求");
    expect(workspace.getSnapshot().notice).toBeNull();
  });
  it("轮询跳过中间状态时仍能跟踪重试和自动退避的最终结果", async () => {
    const { workspace, services } = setup();
    const failed = {
      id: "old",
      memorySpaceId: a.spaceId,
      recordId: "record",
      status: "failed",
      createdAt: "2026-11-01",
    } as VectorTask;
    const page = { total: 1, running: 0, queued: 0, blocked: 0, items: [failed] };
    vi.mocked(services.vector.listTasks).mockResolvedValue(page);
    workspace.openVector();
    await workspace.refresh();
    vi.mocked(services.vector.retry).mockResolvedValue({
      taskId: "new",
      created: 1,
      reused: 0,
      promoted: 0,
      skipped: 0,
    });
    await workspace.vectorAction(["old"], "retry");
    expect(workspace.getSnapshot().vectorFeedback[0]).toMatchObject({
      id: "new",
      status: "queued",
    });
    page.items = [
      { ...failed, dismissed: true },
      { ...failed, id: "new", createdAt: "2026-11-02", retryOf: "old", dismissed: true },
      {
        ...failed,
        id: "auto",
        createdAt: "2026-11-03",
        status: "succeeded",
        transientAttempts: 1,
        retryOf: "new",
      },
    ];
    await workspace.refresh();
    expect(workspace.getSnapshot().vectorFeedback[0]).toMatchObject({
      id: "auto",
      status: "succeeded",
    });
    expect(workspace.getSnapshot().vectors).toHaveLength(0);
    expect(workspace.getSnapshot().vectorHistory).toHaveLength(3);
    workspace.setContext(b);
    expect(workspace.getSnapshot().vectorFeedback).toEqual([]);
  });
  it("在当前空间读取执行过程，原地重试不重新入队且阻止连点", async () => {
    const { workspace, services } = setup();
    workspace.getTrace("current");
    expect(services.trace.get).toHaveBeenCalledWith(a.spaceId, "current");
    await Promise.all([
      workspace.retryCurrentRequest("current"),
      workspace.retryCurrentRequest("current"),
    ]);
    expect(services.tasks.retryCurrentRequest).toHaveBeenCalledExactlyOnceWith(
      a.spaceId,
      "current",
    );
    expect(services.retryFillTaskManually).not.toHaveBeenCalled();
    workspace.setContext(b);
    workspace.getTrace("current");
    expect(services.trace.get).toHaveBeenLastCalledWith(b.spaceId, "current");
    workspace.setContext(null);
    expect(workspace.getTrace("current")).toBeUndefined();
    expect(services.trace.get).toHaveBeenCalledTimes(2);
  });
  it("waits for the real ledger before prefilling the first unplanned run", async () => {
    const { workspace, services } = setup();
    vi.mocked(services.messageCount).mockReturnValue(1045);
    vi.mocked(services.tasks.ledgerStatuses).mockResolvedValue(
      Array.from({ length: 1045 }, (_, floor) => ({
        floor,
        status: floor < 1041 ? "processed" : "untracked",
      })),
    );
    const range = () => resolveFillRange(workspace.getSnapshot(), "20");
    const reading = workspace.refresh();
    expect(range()).toEqual({ from: "", to: "", block: "20" });
    await reading;
    expect(range()).toEqual({ from: "1041", to: "1044", block: "20" });

    vi.mocked(services.tasks.pendingTasks).mockResolvedValue([
      { kind: "floor", status: "running", from: 1041, to: 1041 } as FillTaskView,
      { kind: "floor", status: "queued", from: 1043, to: 1043 } as FillTaskView,
    ]);
    await workspace.refresh();
    expect(range()).toMatchObject({ from: "1042", to: "1042" });
    vi.mocked(services.tasks.ledgerStatuses).mockRejectedValueOnce(new Error("read failed"));
    await workspace.refresh();
    expect(range()).toMatchObject({ from: "", to: "" });
    expect(await workspace.submitFloors("0", "1044", "20")).toMatchObject({ ok: false });
    expect(services.tasks.submit).not.toHaveBeenCalled();
  });

  it("requires an explicit range to refill a fully covered chat", async () => {
    const { workspace, services } = setup();
    vi.mocked(services.tasks.ledgerStatuses).mockResolvedValue(
      Array.from({ length: 10 }, (_, floor) => ({ floor, status: "processed" })),
    );
    await workspace.refresh();
    expect(resolveFillRange(workspace.getSnapshot(), "20")).toMatchObject({ from: "", to: "" });
    expect(await workspace.submitFloors("", "", "20")).toMatchObject({ ok: false });
    expect(services.tasks.submit).not.toHaveBeenCalled();
    expect(await workspace.submitFloors("0", "9", "20")).toMatchObject({ ok: true });
  });

  it("keeps edits through polling and navigation, isolated by both chat and space", async () => {
    vi.stubGlobal("document", {
      hidden: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    const { workspace } = setup();
    const manual = { from: "3", to: "8", block: "4" };
    const stop = workspace.startPolling();
    await workspace.refresh();
    workspace.setFillDraft(manual);
    stop();
    const leave = workspace.startPolling();
    await workspace.refresh();
    expect(resolveFillRange(workspace.getSnapshot(), "20")).toEqual(manual);
    workspace.setContext({ ...a, chatKey: b.chatKey });
    expect(workspace.getSnapshot().fillDraft).toBeNull();
    workspace.setContext({ ...a, spaceId: b.spaceId });
    expect(workspace.getSnapshot().fillDraft).toBeNull();
    workspace.setContext(a);
    await workspace.refresh();
    expect(resolveFillRange(workspace.getSnapshot(), "20")).toEqual(manual);
    leave();
  });

  it("only clears the submitted draft after acceptance and waits for fresh coverage", async () => {
    const { workspace, services } = setup();
    const manual = { from: "0", to: "4", block: "3" };
    await workspace.refresh();
    workspace.setFillDraft(manual);
    vi.mocked(services.tasks.submit).mockRejectedValueOnce(new Error("failed"));
    expect(await workspace.submitFloors("0", "4", "3")).toMatchObject({ ok: false });
    expect(workspace.getSnapshot().fillDraft).toEqual(manual);
    let finishRead!: () => void;
    vi.mocked(services.tasks.pendingTasks).mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = () => resolve([]);
      }),
    );
    const oldRead = workspace.refresh();
    expect(await workspace.submitFloors("0", "4", "3")).toMatchObject({ ok: true });
    finishRead();
    await oldRead;
    expect(workspace.getSnapshot()).toMatchObject({ fillDraft: null, coverage: null });
    vi.mocked(services.tasks.pendingTasks).mockResolvedValue([
      { kind: "floor", status: "queued", from: 0, to: 4 } as FillTaskView,
    ]);
    await workspace.refresh();
    expect(resolveFillRange(workspace.getSnapshot(), "20")).toEqual({
      from: "5",
      to: "9",
      block: "20",
    });
  });
  it("retries the selected fill task through the manual action in the current space", async () => {
    const { services, workspace } = setup();
    workspace.setContext(b);
    expect(await workspace.fillAction("failed-fill", "retry")).toEqual({ ok: true, error: null });
    expect(services.retryFillTaskManually).toHaveBeenCalledExactlyOnceWith(
      b.spaceId,
      "failed-fill",
    );
  });
  it("marks the current space and refreshes its floor ledger", async () => {
    vi.stubGlobal("document", {
      hidden: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    const { services, workspace } = setup();
    const stop = workspace.startPolling();
    await workspace.refresh();
    vi.mocked(services.tasks.markFloorStatuses).mockImplementation(async () => {
      vi.mocked(services.tasks.ledgerStatuses).mockResolvedValue([
        { floor: 2, status: "processed" },
      ]);
    });
    expect(await workspace.markFloors("2", "4", "processed")).toMatchObject({ ok: true });
    await workspace.refresh();
    expect(services.tasks.markFloorStatuses).toHaveBeenCalledWith(a.spaceId, 2, 4, "processed");
    expect(workspace.getSnapshot()).toMatchObject({
      ledger: [{ floor: 2, status: "processed" }],
      notice: "楼层进度已提交，保存状态见工作台顶部",
    });
    stop();
  });
  it("keeps committed floor progress successful when the host save fails", async () => {
    const { services, workspace } = setup();
    vi.mocked(services.tasks.markFloorStatuses).mockRejectedValueOnce(
      new MemoryCommitPersistenceError(new Error("ST save failed")),
    );
    expect(await workspace.markFloors("2", "4", "processed")).toEqual({ ok: true, error: null });
    expect(workspace.getSnapshot().notice).toBe("楼层进度已提交，保存状态见工作台顶部");
    expect(services.tasks.markFloorStatuses).toHaveBeenCalledOnce();
  });
  it("rejects empty, reversed and out-of-bounds ranges before marking", async () => {
    const { services, workspace } = setup();
    for (const [from, to] of [
      ["", "2"],
      ["0", ""],
      ["4", "2"],
      ["0", "10"],
      ["1.5", "3"],
    ]) {
      expect(await workspace.markFloors(from!, to!, "untracked")).toMatchObject({ ok: false });
    }
    expect(services.tasks.markFloorStatuses).not.toHaveBeenCalled();
  });
  it("shows service errors and keeps a completed mark from leaking into another chat", async () => {
    const { services, workspace } = setup();
    vi.mocked(services.tasks.markFloorStatuses).mockRejectedValueOnce(
      new Error("已有运行中的任务"),
    );
    expect(await workspace.markFloors("0", "2", "error")).toMatchObject({
      ok: false,
      error: "已有运行中的任务",
    });
    expect(workspace.getSnapshot().error).toBeNull();
    let finish!: () => void;
    vi.mocked(services.tasks.markFloorStatuses).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const marking = workspace.markFloors("0", "2", "untracked");
    await workspace.markFloors("0", "2", "untracked");
    expect(services.tasks.markFloorStatuses).toHaveBeenCalledTimes(2);
    workspace.setContext(b);
    finish();
    await marking;
    expect(workspace.getSnapshot()).toMatchObject({
      context: b,
      busy: false,
      notice: null,
      error: null,
    });
  });
  it("keeps the submission busy across A to B to A and clears its draft on success", async () => {
    const { services, workspace } = setup();
    let finish!: () => void;
    vi.mocked(services.tasks.submitInit).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return undefined as never;
    });
    workspace.setDraft("A draft");
    const submitting = workspace.submitInit();
    workspace.setContext(b);
    expect(workspace.getSnapshot().busy).toBe(false);
    workspace.setContext(a);
    expect(workspace.getSnapshot()).toMatchObject({ busy: true, draft: "A draft" });
    await workspace.submitInit();
    expect(services.tasks.submitInit).toHaveBeenCalledTimes(1);
    finish();
    await submitting;
    expect(workspace.getSnapshot()).toMatchObject({
      busy: false,
      draft: "",
      notice: "初始化任务已加入队列",
    });
    expect(workspace.hasUnsavedChanges()).toBe(false);
  });
  it("finishes A without changing B's draft or independent pending submission", async () => {
    const { services, workspace } = setup();
    let finishA!: () => void;
    let failB!: (error: Error) => void;
    vi.mocked(services.tasks.submitInit)
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          finishA = resolve;
        });
        return undefined as never;
      })
      .mockImplementationOnce(async () => {
        await new Promise<void>((_, reject) => {
          failB = reject;
        });
        return undefined as never;
      });
    workspace.setDraft("A draft");
    const submittingA = workspace.submitInit();
    workspace.setContext(b);
    workspace.setDraft("B draft");
    const submittingB = workspace.submitInit();
    finishA();
    await submittingA;
    expect(workspace.getSnapshot()).toMatchObject({ busy: true, draft: "B draft", notice: null });
    workspace.setContext(a);
    expect(workspace.getSnapshot()).toMatchObject({ busy: false, draft: "" });
    workspace.setContext(b);
    failB(new Error("B failed"));
    await submittingB;
    expect(workspace.getSnapshot()).toMatchObject({
      busy: false,
      draft: "B draft",
      error: "B failed",
    });
    await workspace.submitInit();
    expect(services.tasks.submitInit).toHaveBeenCalledTimes(3);
  });
  it("waits for every read to settle after a failure before another refresh", async () => {
    const { services, workspace } = setup();
    let finish!: (value: Awaited<ReturnType<TasksServices["tasks"]["recentTasks"]>>) => void;
    vi.mocked(services.tasks.pendingTasks).mockRejectedValueOnce(new Error("read failed"));
    vi.mocked(services.tasks.recentTasks).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const first = workspace.refresh();
    await Promise.resolve();
    workspace.refresh();
    await Promise.resolve();
    expect(services.tasks.recentTasks).toHaveBeenCalledTimes(1);
    finish([]);
    await first;
    expect(services.tasks.recentTasks).toHaveBeenCalledTimes(2);
    expect(workspace.getSnapshot().loadError).toBeNull();
  });
  it("retains conversation drafts and rejects submissions against changed host identity", async () => {
    const { services, workspace } = setup();
    workspace.setDraft("A draft");
    workspace.setContext(b);
    workspace.setDraft("B draft");
    workspace.setContext(a);
    expect(workspace.getSnapshot().draft).toBe("A draft");
    vi.mocked(services.assertContext).mockImplementation(() => {
      throw new Error("对话已变化");
    });
    await workspace.submitInit();
    expect(services.tasks.submitInit).not.toHaveBeenCalled();
    expect(workspace.getSnapshot().error).toBe("对话已变化");
    expect(workspace.getSnapshot().draft).toBe("A draft");
  });
  it("serializes refreshes and ignores old success across A to B to A", async () => {
    const { services, workspace } = setup();
    workspace.openVector();
    let resolve!: (value: Awaited<ReturnType<TasksServices["vector"]["listTasks"]>>) => void;
    vi.mocked(services.vector.listTasks).mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const first = workspace.refresh();
    workspace.setContext(b);
    workspace.setContext(a);
    workspace.openVector();
    const second = workspace.refresh();
    expect(services.vector.listTasks).toHaveBeenCalledTimes(1);
    resolve({ items: [], total: 99, queued: 0, running: 0, blocked: 0 });
    await Promise.all([first, second]);
    expect(services.vector.listTasks).toHaveBeenCalledTimes(2);
    expect(workspace.getSnapshot().vectors.length).toBe(0);
  });
  it("does not publish errors or completion notices into another conversation", async () => {
    const { services, workspace } = setup();
    let reject!: (error: Error) => void;
    vi.mocked(services.tasks.submitInit).mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    workspace.setDraft("A draft");
    const submitting = workspace.submitInit();
    workspace.setContext(b);
    workspace.setDraft("B draft");
    reject(new Error("A failed"));
    await submitting;
    expect(workspace.getSnapshot()).toMatchObject({
      error: null,
      busy: false,
      draft: "B draft",
      notice: null,
    });
    workspace.setContext(a);
    expect(workspace.getSnapshot().draft).toBe("A draft");
  });
  it("validates range before enqueue and returns the error to the confirmation dialog", async () => {
    const { services, workspace } = setup();
    const invalid = await workspace.submitFloors("0", "10", "20");
    expect(invalid).toEqual({ ok: false, error: expect.stringContaining("超出范围") });
    expect(services.tasks.submit).not.toHaveBeenCalled();
    await workspace.refresh();
    expect(workspace.getSnapshot().error).toBeNull();
    await expect(workspace.submitFloors("0", "9", "2")).resolves.toEqual({
      ok: true,
      error: null,
    });
    expect(services.tasks.submit).toHaveBeenCalledWith({
      memorySpaceId: a.spaceId,
      from: 0,
      to: 9,
      blockSize: 2,
    });
  });
  it("writes chat config only for the current context and surfaces write failures", () => {
    const { services, workspace } = setup();
    workspace.updateCleaningSelection("rule-1");
    workspace.updateAgentPresetOverride("preset-1");
    expect(services.chatConfig.writeCleaningSelection).toHaveBeenCalledWith("rule-1");
    expect(services.chatConfig.writeAgentPresetOverride).toHaveBeenCalledWith("preset-1");
    expect(workspace.getSnapshot()).toMatchObject({
      cleaningSelection: undefined,
      agentPresetOverride: undefined,
      configNotice: "当前对话的 Agent 预设已保存",
    });
    vi.mocked(services.assertContext).mockImplementationOnce(() => {
      throw new Error("对话已变化");
    });
    workspace.updateCleaningSelection("rule-2");
    expect(services.chatConfig.writeCleaningSelection).not.toHaveBeenCalledWith("rule-2");
    expect(workspace.getSnapshot()).toMatchObject({
      configError: "对话已变化",
      configNotice: null,
    });
  });
  it("stops hidden and unmounted polling without cancelling background tasks", async () => {
    vi.useFakeTimers();
    const doc = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("document", doc);
    const { services, workspace } = setup();
    workspace.openVector();
    const stop = workspace.startPolling();
    await workspace.refresh();
    const calls = vi.mocked(services.vector.listTasks).mock.calls.length;
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(services.vector.listTasks).toHaveBeenCalledTimes(calls);
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    await workspace.refresh();
    stop();
    const afterStop = vi.mocked(services.vector.listTasks).mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(services.vector.listTasks).toHaveBeenCalledTimes(afterStop);
    expect(services.tasks.cancel).not.toHaveBeenCalled();
    expect(services.vector.cancelMany).not.toHaveBeenCalled();
  });
});
