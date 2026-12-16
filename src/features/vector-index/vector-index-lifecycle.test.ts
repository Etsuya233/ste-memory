import { describe, expect, it, vi } from "vitest";
import type {
  MemoryField,
  MemoryFieldRepository,
  MemoryRecord,
  MemoryRecordRepository,
  MemorySpaceId,
  MemoryTable,
  MemoryTableId,
  MemoryTableRepository,
} from "../memory/index.ts";
import { VectorIndexService } from "./vector-index-service.ts";
import {
  VectorEmbeddingRequestError,
  type RecordVector,
  type VectorEmbeddingPort,
  type VectorIndexRepository,
  type VectorScope,
  type VectorSuppression,
  type VectorTask,
} from "./types.ts";

const current = "current" as MemorySpaceId;
const background = "background" as MemorySpaceId;

function fixture() {
  const tables = new Map<string, MemoryTable>();
  const records = new Map<string, MemoryRecord>();
  const fields = new Map<string, MemoryField[]>();
  const tasks = new Map<string, VectorTask>();
  const vectors = new Map<string, RecordVector>();
  const suppressions = new Map<string, VectorSuppression>();
  const requests: {
    input: string;
    resolve: (value: number[]) => void;
    reject: (error: Error) => void;
  }[] = [];
  let currentSpace = current;
  let paused = false;
  function add(
    spaceId: MemorySpaceId,
    suffix: string,
    updateMode: "manual" | "automatic" = "automatic",
  ) {
    const tableId = `table-${suffix}` as MemoryTableId;
    const recordId = `record-${suffix}` as MemoryRecord["id"];
    const table = {
      id: tableId,
      memorySpaceId: spaceId,
      vectorIndex: {
        enabled: true,
        source: "custom",
        updateMode,
        groups: [{ key: "group", id: "group", name: "内容", fieldIds: [`field-${suffix}`] }],
      },
    } as unknown as MemoryTable;
    const record = {
      id: recordId,
      memorySpaceId: spaceId,
      tableId,
      payload: { [`field-${suffix}`]: suffix, [`other-${suffix}`]: "unchanged" },
      displayText: suffix,
    } as unknown as MemoryRecord;
    tables.set(tableId, table);
    records.set(recordId, record);
    fields.set(tableId, [
      { id: `field-${suffix}`, name: "内容", enabled: true, position: 0, type: "short_text" },
      { id: `other-${suffix}`, name: "无关", enabled: true, position: 1, type: "short_text" },
    ] as MemoryField[]);
    return {
      table,
      record,
      scope: { memorySpaceId: spaceId, tableId, recordId } as Required<VectorScope>,
    };
  }
  const inScope = (
    item: { memorySpaceId: MemorySpaceId; tableId?: MemoryTableId; recordId?: MemoryRecord["id"] },
    scope: VectorScope,
  ) =>
    item.memorySpaceId === scope.memorySpaceId &&
    (!scope.tableId || item.tableId === scope.tableId) &&
    (!scope.recordId || item.recordId === scope.recordId);
  const repository: VectorIndexRepository = {
    saveTask: async (task) => {
      tasks.set(task.id, task);
    },
    getTask: async (id) => tasks.get(id),
    listTasks: async (scope) =>
      [...tasks.values()].filter((task) => scope === undefined || inScope(task, scope)),
    deleteTasks: async (scope) => {
      for (const [id, task] of tasks) {
        if (inScope(task, scope)) {
          tasks.delete(id);
        }
      }
    },
    saveVector: async (vector) => {
      vectors.set(vector.id, vector);
    },
    getVector: async (id) => vectors.get(id),
    listVectors: async (scope) => [...vectors.values()].filter((vector) => inScope(vector, scope)),
    deleteVector: async (id) => {
      vectors.delete(id);
    },
    deleteVectors: async (scope) => {
      for (const [id, vector] of vectors) {
        if (inScope(vector, scope)) {
          vectors.delete(id);
        }
      }
    },
    saveSuppression: async (suppression) => {
      suppressions.set(suppression.id, suppression);
    },
    getSuppression: async (id) => suppressions.get(id),
    deleteSuppression: async (id) => {
      suppressions.delete(id);
    },
    deleteSuppressions: async (scope) => {
      for (const [id, suppression] of suppressions) {
        if (suppression.memorySpaceId === scope.memorySpaceId) {
          suppressions.delete(id);
        }
      }
    },
    listSuppressions: async () => [...suppressions.values()],
  };
  const embedding: VectorEmbeddingPort = {
    getProfile: () => ({ model: "test", version: "v1", maxInputChars: 1000, dimensions: 2 }),
    embed: (input) =>
      new Promise((resolve, reject) => {
        requests.push({ input, resolve, reject });
      }),
  };
  const fieldRepository = {
    list: async (_space, tableId) => fields.get(tableId)!,
  } as MemoryFieldRepository;
  function service() {
    return new VectorIndexService(
      {
        find: async (_space, id) => tables.get(id),
        list: async (spaceId) =>
          [...tables.values()].filter((table) => table.memorySpaceId === spaceId),
      } as MemoryTableRepository,
      fieldRepository,
      {
        find: async (_space, _table, id) => records.get(id),
        list: async (_space, tableId) =>
          [...records.values()].filter((record) => record.tableId === tableId),
      } as MemoryRecordRepository,
      embedding,
      repository,
      () => currentSpace,
      undefined,
      undefined,
      () => paused,
    );
  }
  return {
    add,
    service,
    tasks,
    vectors,
    suppressions,
    requests,
    embedding,
    records,
    tables,
    fieldRepository,
    repository,
    setPaused: (value: boolean) => {
      paused = value;
    },
    setCurrent: (id: MemorySpaceId) => {
      currentSpace = id;
    },
  };
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("向量任务生命周期与调度", () => {
  it("跨空间取消中断项后，即使再次切回也不恢复请求", async () => {
    const ctx = fixture();
    const item = ctx.add(current, "interrupted");
    const service = ctx.service();
    const { taskId } = await service.submit(item.scope, { source: "automatic" });
    await flush();
    ctx.setCurrent(background);
    await service.pauseSpace(current);
    ctx.requests[0]!.resolve([1, 2]);
    await flush();
    expect(await service.cancelMany([taskId!])).toBe(1);
    expect(await service.cancelMany([taskId!])).toBe(0);
    expect(ctx.tasks.get(taskId!)).toMatchObject({ status: "interrupted", dismissed: true });
    ctx.setCurrent(current);
    await service.reconcile(item.scope);
    await flush();
    expect(ctx.requests).toHaveLength(1);
    expect(ctx.vectors.size).toBe(0);
  });

  it("移除连接时保留等待、失败及中断项，重新配置前不发出请求", async () => {
    const ctx = fixture();
    const service = ctx.service();
    const first = ctx.add(current, "one", "manual");
    const second = ctx.add(current, "two", "manual");
    const third = ctx.add(current, "three", "manual");
    await service.submit(first.scope, { source: "manual" });
    await flush();
    ctx.requests[0]!.reject(new Error("失败"));
    await flush();
    await service.submit(second.scope, { source: "manual" });
    await flush();
    await service.submit(third.scope, { source: "manual" });
    const profile = ctx.embedding.getProfile;
    ctx.embedding.getProfile = () => null;
    await service.pauseSpace(current);
    ctx.requests[1]!.resolve([1, 2]);
    await flush();
    await service.reconcile({ memorySpaceId: current });
    expect([...ctx.tasks.values()].filter((t) => !t.dismissed).map((t) => t.status)).toEqual([
      "failed",
      "interrupted",
      "queued",
    ]);
    expect(ctx.requests).toHaveLength(2);
    ctx.embedding.getProfile = profile;
    await service.reconcile({ memorySpaceId: current });
    await flush();
    expect(ctx.requests).toHaveLength(3);
    expect(service.queueBlock()).toBeNull();
    expect((await service.listTasks({ statuses: ["queued"] })).items[0]!.waitReason).toBeNull();
  });

  it("失败重试返回可追踪的新任务，超过已有手动任务，成功后不复活原失败", async () => {
    const ctx = fixture();
    const retry = ctx.add(current, "retry", "manual");
    const manual = ctx.add(current, "manual", "manual");
    const service = ctx.service();
    await service.submit(retry.scope, { source: "manual" });
    await flush();
    ctx.requests[0]!.reject(new Error("失败"));
    await flush();
    const original = [...ctx.tasks.values()][0]!;
    ctx.setPaused(true);
    await service.submit(manual.scope, { source: "manual" });
    const result = await service.retry(original.id);
    expect(result.created).toBe(1);
    expect(ctx.tasks.get(original.id)).toMatchObject({ status: "failed", dismissed: true });
    expect(ctx.tasks.get(result.taskId!)).toMatchObject({
      retryOf: original.id,
      status: "queued",
      attempt: 2,
    });
    expect((await service.retry(original.id)).taskId).toBe(result.taskId);
    expect(await service.cancel(original.id)).toBe(false);
    ctx.setPaused(false);
    service.wakeQueue();
    await flush();
    expect(ctx.requests[1]!.input).toBe("内容：retry");
    ctx.requests[1]!.resolve([1, 2]);
    await flush();
    expect(ctx.tasks.get(result.taskId!)?.status).toBe("succeeded");
    expect(await service.retry(original.id)).toMatchObject({ created: 0, reason: "ready" });
  });

  it("未配置连接时保留失败，分组移除后明确结束待处理项", async () => {
    const ctx = fixture();
    const item = ctx.add(current, "target");
    const service = ctx.service();
    await service.submit(item.scope, { source: "manual" });
    await flush();
    ctx.requests[0]!.reject(new Error("失败"));
    await flush();
    const failed = [...ctx.tasks.values()][0]!;
    const profile = ctx.embedding.getProfile;
    ctx.embedding.getProfile = () => null;
    expect(await service.retry(failed.id)).toMatchObject({
      reason: "unavailable",
      skippedByReason: { unavailable: 1 },
    });
    expect(ctx.tasks.get(failed.id)?.dismissed).toBeFalsy();
    ctx.embedding.getProfile = profile;
    ctx.tables.delete(item.table.id);
    expect(await service.retry(failed.id)).toMatchObject({ reason: "missing" });
    expect(ctx.tasks.get(failed.id)?.dismissed).toBe(true);
    expect(ctx.requests).toHaveLength(1);
  });

  it("切回聊天后恢复普通手动请求，已发送的强制重算等待明确确认", async () => {
    const ctx = fixture();
    const first = ctx.add(current, "ordinary", "manual");
    const forced = ctx.add(current, "force", "manual");
    const service = ctx.service();
    for (const item of [first, forced]) {
      await service.submit(item.scope, { source: "manual", force: item === forced });
      await flush();
      ctx.setCurrent(background);
      await service.pauseSpace(current);
      ctx.requests.at(-1)!.resolve([1, 2]);
      await flush();
      expect([...ctx.vectors.values()].some((v) => v.recordId === item.record.id)).toBe(false);
      ctx.setCurrent(current);
      await service.reconcile(item.scope);
      await flush();
      if (item === first) {
        expect(ctx.requests).toHaveLength(2);
        ctx.requests.at(-1)!.resolve([1, 2]);
        await flush();
      }
    }
    const confirmation = [...ctx.tasks.values()].find((task) => task.status === "queued")!;
    expect(confirmation.requiresConfirmation).toBe(true);
    expect(ctx.requests).toHaveLength(3);
    await service.reconcile(forced.scope);
    await flush();
    expect(ctx.requests).toHaveLength(3);
    expect((await service.retry(confirmation.id)).taskId).toBe(confirmation.id);
    await flush();
    expect(ctx.requests[3]!.input).toBe("内容：force");
  });

  it("非当前对话手动任务不影响本对话的等待原因，可跨对话取消并抑制自动重提", async () => {
    const ctx = fixture();
    const other = ctx.add(background, "other");
    const service = ctx.service();
    const id = (await service.submit(other.scope, { source: "manual" })).taskId!;
    await service.submit(ctx.add(current, "current").scope, { source: "automatic" });
    await flush();
    expect((await service.listTasks()).items.find((task) => task.id === id)?.waitReason).toContain(
      "对应对话",
    );
    expect(await service.cancelMany([id, id])).toBe(1);
    ctx.setCurrent(background);
    expect((await service.reconcile(other.scope)).created).toBe(0);
    expect(ctx.tasks.get(id)?.status).toBe("cancelled");
  });

  it("临时故障尊重服务延迟，最多自动重发两次，失败历史只保留一个待处理目标", async () => {
    vi.useFakeTimers();
    try {
      const ctx = fixture();
      const service = ctx.service();
      await service.submit(ctx.add(current, "limited").scope, { source: "manual" });
      await vi.advanceTimersByTimeAsync(0);
      for (const delay of [8000, 15000]) {
        const count = ctx.requests.length;
        ctx.requests
          .at(-1)!
          .reject(new VectorEmbeddingRequestError("HTTP 429", "connection", true, true, 8000));
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(service.queueBlock()).toContain("自动重试");
        expect(ctx.requests).toHaveLength(count);
        await vi.advanceTimersByTimeAsync(1);
        expect(ctx.requests).toHaveLength(count + 1);
      }
      ctx.requests
        .at(-1)!
        .reject(new VectorEmbeddingRequestError("HTTP 429", "connection", true, true));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ctx.requests).toHaveLength(3);
      expect(service.queueBlock()).toBe("HTTP 429");
      expect(
        [...ctx.tasks.values()].filter((t) => t.status === "failed" && !t.dismissed),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["排队项", "刷新前的原请求"])(
    "取消%s会停止自动重发，继续执行其他任务",
    async (source) => {
      vi.useFakeTimers();
      try {
        const ctx = fixture();
        const service = ctx.service();
        const limited = ctx.add(current, "limited");
        const { taskId } = await service.submit(limited.scope, { source: "manual" });
        await vi.advanceTimersByTimeAsync(0);
        ctx.requests[0]!.reject(
          new VectorEmbeddingRequestError("HTTP 429", "connection", true, true),
        );
        await vi.advanceTimersByTimeAsync(0);
        const queued = [...ctx.tasks.values()].find((t) => t.status === "queued")!;
        await service.submit(ctx.add(current, "other").scope, { source: "manual" });
        expect(await service.cancel(source === "排队项" ? queued.id : taskId!)).toBe(true);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(ctx.tasks.get(queued.id)?.status).toBe("cancelled");
        expect(ctx.requests.map((r) => r.input)).toEqual(["内容：limited", "内容：other"]);
        expect(service.queueBlock()).toBeNull();
        const manual = await service.submit(limited.scope, { source: "manual" });
        expect(await service.cancel(taskId!)).toBe(false);
        expect(ctx.tasks.get(manual.taskId!)?.status).toBe("queued");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("倒计时结束时不跨对话发出旧请求，清除后再打开也不会重建", async () => {
    vi.useFakeTimers();
    try {
      const ctx = fixture();
      const item = ctx.add(current, "limited");
      const service = ctx.service();
      const { taskId } = await service.submit(item.scope, { source: "automatic" });
      await vi.advanceTimersByTimeAsync(0);
      ctx.requests[0]!.reject(
        new VectorEmbeddingRequestError("HTTP 429", "connection", true, true),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect([...ctx.tasks.values()].find((task) => task.status === "queued")).toMatchObject({
        retryOf: taskId,
        attempt: 2,
      });
      ctx.setCurrent(background);
      await service.pauseSpace(current);
      await vi.advanceTimersByTimeAsync(6000);
      expect(ctx.requests).toHaveLength(1);
      ctx.setCurrent(current);
      await service.clear(item.scope);
      await service.reconcile(item.scope);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ctx.requests).toHaveLength(1);
      expect(ctx.tasks.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("全局暂停在重启和切换空间后保留队列，只恢复当前空间的任务", async () => {
    const ctx = fixture();
    const first = ctx.add(current, "running");
    const second = ctx.add(current, "queued");
    const other = ctx.add(background, "other");
    const service = ctx.service();
    await service.submit(first.scope, { source: "manual" });
    await flush();
    expect(ctx.requests).toHaveLength(1);
    ctx.setPaused(true);
    await service.submit(second.scope, { source: "manual" });
    await service.submit(other.scope, { source: "manual" });

    const restarted = ctx.service();
    await restarted.start();
    ctx.setCurrent(background);
    await restarted.reconcile(other.scope);
    await flush();
    expect(ctx.requests).toHaveLength(1);
    expect([...ctx.tasks.values()].map((task) => task.status)).toEqual([
      "interrupted",
      "queued",
      "queued",
    ]);

    ctx.setPaused(false);
    restarted.wakeQueue();
    await flush();
    expect(ctx.requests.map(({ input }) => input)).toEqual(["内容：running", "内容：other"]);
    ctx.requests[1]!.resolve([1, 2]);
    await flush();
    ctx.setCurrent(current);
    await restarted.reconcile(second.scope);
    await flush();
    expect(ctx.requests[2]?.input).toBe("内容：queued");
    ctx.requests[2]!.resolve([1, 2]);
    ctx.requests[0]!.resolve([1, 2]);
    await flush();
    expect([...ctx.tasks.values()].map((task) => task.status)).toEqual([
      "interrupted",
      "succeeded",
      "succeeded",
    ]);
  });

  it("写入运行状态期间暂停时，原任务回到队列且不发出请求", async () => {
    const ctx = fixture();
    const item = ctx.add(current, "before-request");
    const service = ctx.service();
    const saveTask = ctx.repository.saveTask;
    ctx.repository.saveTask = async (task) => {
      await saveTask(task);
      if (task.status === "running") {
        ctx.setPaused(true);
      }
    };

    await service.submit(item.scope, { source: "manual" });
    await flush();
    const [task] = ctx.tasks.values();
    expect(task).toMatchObject({ status: "queued", startedAt: null });
    expect(ctx.requests).toHaveLength(0);

    ctx.repository.saveTask = saveTask;
    ctx.setPaused(false);
    service.wakeQueue();
    await flush();
    expect(ctx.requests).toHaveLength(1);
    ctx.requests[0]!.resolve([1, 2]);
    await flush();
    expect(ctx.tasks.get(task!.id)?.status).toBe("succeeded");
  });

  it.each(["cancel", "stop", "purge"] as const)(
    "目标检查期间 %s 不会复活排队任务",
    async (action) => {
      const ctx = fixture();
      const blocker = ctx.add(current, "blocker");
      const item = ctx.add(current, "target");
      const service = ctx.service();
      await service.submit(blocker.scope, { source: "manual" });
      await flush();
      await service.submit(item.scope, { source: "manual" });
      const task = [...ctx.tasks.values()].find((row) => row.recordId === item.record.id)!;
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const checking = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const list = ctx.fieldRepository.list.bind(ctx.fieldRepository);
      ctx.fieldRepository.list = async (spaceId, tableId) => {
        if (tableId === item.table.id) {
          entered();
          await gate;
        }
        return list(spaceId, tableId);
      };
      ctx.requests[0]!.resolve([1, 2]);
      await checking;
      if (action === "cancel") {
        await service.cancel(task.id);
      } else {
        await service[action](item.scope);
      }
      release();
      await flush();
      expect(ctx.requests).toHaveLength(1);
      expect(ctx.tasks.get(task.id)?.status).toBe(
        action === "cancel" ? "cancelled" : action === "stop" ? "interrupted" : undefined,
      );
    },
  );

  it("离开聊天只中断running请求，保留queued，迟到结果不写向量", async () => {
    const ctx = fixture();
    const first = ctx.add(current, "running");
    const second = ctx.add(current, "queued");
    const service = ctx.service();
    await service.submit(first.scope, { source: "manual" });
    await flush();
    await service.submit(second.scope, { source: "manual" });
    ctx.setCurrent(background);
    await service.pauseSpace(current);
    expect([...ctx.tasks.values()].find((task) => task.recordId === first.record.id)!.status).toBe(
      "interrupted",
    );
    expect([...ctx.tasks.values()].find((task) => task.recordId === second.record.id)!.status).toBe(
      "queued",
    );
    ctx.requests[0]!.resolve([1, 2]);
    await flush();
    expect(ctx.vectors.size).toBe(0);
    expect(ctx.requests).toHaveLength(1);
  });

  it("在途请求失败后由强制后继接管，清除历史不会留下待处理失败", async () => {
    const ctx = fixture();
    const item = ctx.add(current, "force-after-failure", "manual");
    const service = ctx.service();
    await service.submit(item.scope, { source: "manual" });
    await flush();
    await service.submit(item.scope, { source: "manual", force: true });
    ctx.requests[0]!.reject(new Error("单项失败"));
    await flush();
    expect([...ctx.tasks.values()].find((t) => t.status === "failed")?.dismissed).toBe(true);
    expect(ctx.suppressions.size).toBe(0);
    ctx.requests[1]!.resolve([1, 2]);
    await flush();
    expect(ctx.vectors.size).toBe(1);
  });

  it("失败的强制重算重试保留 force，旧缓存不会跳过请求", async () => {
    const ctx = fixture();
    const item = ctx.add(current, "target");
    const service = ctx.service();
    await service.submit(item.scope, { source: "manual" });
    await flush();
    ctx.requests[0]!.resolve([1, 2]);
    await flush();
    await service.submit(item.scope, { source: "manual", force: true });
    await flush();
    ctx.requests[1]!.reject(new Error("临时失败"));
    await flush();
    const failed = [...ctx.tasks.values()].find((task) => task.status === "failed")!;
    expect(ctx.vectors.size).toBe(1);
    expect((await service.retry(failed.id)).created).toBe(1);
    await flush();
    expect(ctx.requests).toHaveLength(3);
    expect([...ctx.tasks.values()].find((task) => task.status === "running")?.force).toBe(true);
  });

  it.each(["cancelled", "failed"] as const)("等价分组替换身份后保留 %s 抑制", async (reason) => {
    const ctx = fixture();
    const item = ctx.add(current, "target");
    const service = ctx.service();
    await service.submit(item.scope, { source: "automatic" });
    await flush();
    if (reason === "cancelled") {
      await service.cancel([...ctx.tasks.values()][0]!.id);
      ctx.requests[0]!.resolve([1, 2]);
    } else {
      ctx.requests[0]!.reject(new Error("临时失败"));
    }
    await flush();
    ctx.tables.set(item.table.id, {
      ...item.table,
      vectorIndex: {
        ...item.table.vectorIndex!,
        source: "preset",
        presetGroups: [{ ...item.table.vectorIndex!.groups[0]!, id: "preset-group", name: "改名" }],
      },
    });
    expect((await service.reconcile(item.scope)).created).toBe(0);
    await flush();
    expect(ctx.requests).toHaveLength(1);
    expect(
      [...ctx.suppressions.values()].some((row) => row.id.includes("\u0000preset-group\u0000")),
    ).toBe(true);
    expect(ctx.suppressions.size).toBe(1);
    expect((await service.submit(item.scope, { source: "manual" })).created).toBe(1);
    await flush();
    ctx.requests[1]!.resolve([1, 2]);
    await flush();
    expect(ctx.suppressions.size).toBe(0);
    expect((await service.reconcile(item.scope)).created).toBe(0);
    expect(ctx.suppressions.size).toBe(0);
  });

  it("仍存在的已取消分组不抑制另一份相同字段的独立分组", async () => {
    const ctx = fixture();
    const item = ctx.add(current, "target");
    const service = ctx.service();
    await service.submit(item.scope, { source: "automatic" });
    await flush();
    await service.cancel([...ctx.tasks.values()][0]!.id);
    ctx.requests[0]!.resolve([1, 2]);
    await flush();
    ctx.tables.set(item.table.id, {
      ...item.table,
      vectorIndex: {
        ...item.table.vectorIndex!,
        groups: [
          ...item.table.vectorIndex!.groups,
          { ...item.table.vectorIndex!.groups[0]!, id: "independent", name: "独立分组" },
        ],
      },
    });
    expect((await service.reconcile(item.scope)).created).toBe(1);
    await flush();
    expect(ctx.requests).toHaveLength(2);
    expect([...ctx.tasks.values()].find((task) => task.status === "running")?.groupId).toBe(
      "independent",
    );
  });
  it("只执行当前聊天队列，手动任务优先，切回其他聊天后继续其排队任务", async () => {
    const ctx = fixture();
    const blocker = ctx.add(current, "blocker");
    const backgroundAuto = ctx.add(background, "background-auto");
    const currentAuto = ctx.add(current, "current-auto");
    const backgroundManual = ctx.add(background, "background-manual", "manual");
    const currentManual = ctx.add(current, "current-manual", "manual");
    const service = ctx.service();
    await service.submit(blocker.scope, { source: "automatic" });
    await flush();
    expect(ctx.requests.map((request) => request.input)).toEqual(["内容：blocker"]);
    await service.submit(backgroundAuto.scope, { source: "automatic" });
    await service.submit(currentAuto.scope, { source: "automatic" });
    await service.submit(backgroundManual.scope, { source: "manual" });
    await service.submit(currentManual.scope, { source: "manual" });
    for (const expected of ["内容：current-manual", "内容：current-auto"]) {
      ctx.requests.at(-1)!.resolve([1, 2]);
      await flush();
      expect(ctx.requests.at(-1)?.input).toBe(expected);
    }
    ctx.requests.at(-1)!.resolve([1, 2]);
    await flush();
    expect(
      [...ctx.tasks.values()]
        .filter((task) => task.memorySpaceId === background)
        .every((task) => task.status === "queued"),
    ).toBe(true);
    ctx.setCurrent(background);
    await service.reconcile({ memorySpaceId: background });
    await flush();
    expect(ctx.requests.at(-1)!.input).toBe("内容：background-manual");
    ctx.requests.at(-1)!.resolve([1, 2]);
    await flush();
    expect(ctx.requests.at(-1)!.input).toBe("内容：background-auto");
    ctx.requests.at(-1)!.resolve([1, 2]);
    await flush();
    expect([...ctx.tasks.values()].every((task) => task.status === "succeeded")).toBe(true);
  });

  it("取消抑制跨服务重启保留，显式手动提交解除；clear 后自动核对不立刻重建", async () => {
    const ctx = fixture();
    const item = ctx.add(current, "one");
    const service = ctx.service();
    await service.submit(item.scope, { source: "automatic" });
    await flush();
    const task = [...ctx.tasks.values()][0]!;
    await service.cancel(task.id);
    ctx.requests[0]!.resolve([1, 2]);
    await flush();
    const restarted = ctx.service();
    expect((await restarted.reconcile(item.scope)).created).toBe(0);
    expect(ctx.vectors.size).toBe(0);
    expect((await restarted.submit(item.scope, { source: "manual" })).created).toBe(1);
    await flush();
    ctx.requests.at(-1)!.resolve([1, 2]);
    await flush();
    await restarted.clear(item.scope);
    expect(ctx.vectors.size).toBe(0);
    expect((await restarted.reconcile(item.scope)).created).toBe(0);
    expect(ctx.suppressions.size).toBe(1);
  });

  it("排队目标变化作废旧项，无关字段变化不触发重算", async () => {
    const ctx = fixture();
    const blocker = ctx.add(current, "blocker");
    const item = ctx.add(current, "target");
    const service = ctx.service();
    await service.submit(blocker.scope, { source: "manual" });
    await flush();
    await service.submit(item.scope, { source: "automatic" });
    const original = [...ctx.tasks.values()].find((task) => task.recordId === item.record.id)!;
    ctx.records.set(item.record.id, {
      ...item.record,
      payload: { ...item.record.payload, [`other-target`]: "changed" },
    });
    expect((await service.reconcile(item.scope)).created).toBe(0);
    expect(ctx.tasks.get(original.id)?.status).toBe("queued");
    ctx.records.set(item.record.id, {
      ...item.record,
      payload: { ...item.record.payload, [`field-target`]: "new" },
    });
    expect((await service.reconcile(item.scope)).created).toBe(1);
    expect(ctx.tasks.get(original.id)?.status).toBe("obsolete");
    ctx.requests[0]!.resolve([1, 2]);
    await flush();
    expect(ctx.requests.at(-1)?.input).toBe("内容：new");
  });

  it("鉴权全局阻塞保留剩余排队项，自动核对不重复建失败目标", async () => {
    const ctx = fixture();
    const first = ctx.add(current, "first");
    const second = ctx.add(current, "second");
    const service = ctx.service();
    await service.submit(first.scope, { source: "automatic" });
    await flush();
    await service.submit(second.scope, { source: "automatic" });
    ctx.requests[0]!.reject(new VectorEmbeddingRequestError("认证失败", "authentication", true));
    await flush();
    expect(ctx.requests).toHaveLength(1);
    expect([...ctx.tasks.values()].map((task) => task.status).sort()).toEqual(["failed", "queued"]);
    await service.reconcile(first.scope);
    await service.reconcile(second.scope);
    expect(ctx.requests).toHaveLength(1);
    expect([...ctx.tasks.values()].filter((task) => task.status === "queued")).toHaveLength(1);
    expect((await service.getStatus(second.scope)).connection).toBe("blocked");
    const restarted = ctx.service();
    await restarted.start();
    await restarted.reconcile(second.scope);
    await flush();
    expect(ctx.requests).toHaveLength(1);
    expect(restarted.queueBlock()).toBe("认证失败");
    await restarted.resumeConnection();
    await flush();
    expect(ctx.requests[1]?.input).toBe("内容：second");
    ctx.requests[1]!.resolve([1, 2]);
    await flush();
    const restored = ctx.service();
    await restored.start();
    expect(restored.queueBlock()).toBeNull();
  });
  it("同一批重试只恢复一次连接，鉴权失败后其余任务仍可入队", async () => {
    const ctx = fixture();
    const service = ctx.service();
    const ids: string[] = [];
    for (const name of ["one", "two", "three"]) {
      const { taskId } = await service.submit(ctx.add(current, name).scope, { source: "manual" });
      await flush();
      ctx.requests.at(-1)!.reject(new Error("单项失败"));
      await flush();
      ids.push(taskId!);
    }
    const embed = vi
      .spyOn(ctx.embedding, "embed")
      .mockRejectedValue(new VectorEmbeddingRequestError("HTTP 401", "authentication", true));
    for (const id of ids) {
      expect((await service.retry(id, { resumeConnection: id === ids[0] })).created).toBe(1);
      await flush();
    }
    expect(embed).toHaveBeenCalledTimes(1);
    expect((await service.listTasks()).queued).toBe(2);
    embed.mockResolvedValue([1, 2]);
    const failed = [...ctx.tasks.values()].find((t) => t.error === "HTTP 401")!;
    await service.retry(failed.id);
    await flush();
    expect(ctx.vectors.size).toBe(3);
    expect(service.queueBlock()).toBeNull();
  });
});
