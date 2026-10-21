import { describe, expect, it, vi } from "vitest";
import type {
  MemoryField,
  MemoryRecord,
  MemorySpaceId,
  MemoryTable,
  MemoryTableId,
} from "../memory/index.ts";
import type { MemoryView } from "../macros/memory-views.ts";
import {
  automaticSemanticConfig,
  SemanticRetrievalService,
  type SemanticRetrievalPorts,
  type VectorRecord,
} from "./semantic-retrieval-service.ts";

function fixture(count = 2) {
  const spaceId = "space" as MemorySpaceId,
    tableId = "table" as MemoryTableId;
  const table = {
    id: tableId,
    memorySpaceId: spaceId,
    key: "notes",
    name: "Notes",
    enabled: true,
    position: 0,
    semanticIndex: automaticSemanticConfig(),
    displayStrategy: { type: "field", fieldId: "name" },
    description: "",
    prompt: "",
  } as MemoryTable;
  const fields = [
    { id: "name", key: "name", name: "Name", type: "short_text", enabled: true, position: 0 },
    { id: "body", key: "body", name: "Body", type: "long_text", enabled: true, position: 1 },
  ] as MemoryField[];
  let rows = Array.from({ length: count }, (_, i) => ({
    id: `row${i}` as MemoryRecord["id"],
    memorySpaceId: spaceId,
    tableId,
    payload: { name: `Name${i}`, body: i === 0 ? "old promise" : `recent detail ${i}` },
    displayText: `Name${i}`,
    updatedAt: String(i),
    fieldEvidence: {},
    source: { type: "manual" },
    revisionId: `revision${i}` as MemoryRecord["revisionId"],
    revisionSource: "user",
    createdAt: String(i),
  })) as MemoryRecord[];
  const cache = new Map<string, VectorRecord>();
  const view: MemoryView = {
    name: "relevant",
    tableKey: "notes",
    condition: null,
    limit: 1,
    projection: ["body"],
    selection: "semantic",
    semantic: {
      querySource: "fixed",
      fixedText: "old promise",
      recentMessages: 5,
      minimumScore: null,
      characterBudget: 2000,
    },
  };
  let chat = "chat";
  const embed = vi.fn(async (_connection, texts: readonly string[]) =>
    texts.map((text) => new Float32Array(text.includes("old promise") ? [1, 0] : [0, 1])),
  );
  const ports: SemanticRetrievalPorts = {
    reader: {
      getSpace: vi.fn(),
      listTables: async () => [table],
      listFields: async () => fields,
      queryRecords: vi.fn(),
    },
    candidates: async (_space, query) =>
      rows.filter((row) =>
        (query.conditions ?? []).every((condition) => {
          if (condition.operator !== "in") throw new Error("Unexpected test condition");
          return (condition.value as string[]).includes(String(row.payload[condition.fieldId]));
        }),
      ),
    listRecords: async () => rows,
    store: {
      list: async () => [...cache.values()],
      put: async (row) => {
        cache.set(row.recordId, row);
      },
      target: async () => {},
      remove: async (_space, _table, ids) => {
        for (const id of ids) cache.delete(id);
      },
      clear: async () => {
        cache.clear();
      },
    },
    embed,
    readConnection: () => ({
      baseUrl: "https://example.test/v1",
      apiKey: "",
      model: "test",
      dimensions: 2,
      maxInputChars: 2000,
    }),
    readViews: () => [view],
    readChatViews: () => [],
    readEnabledNames: () => [view.name],
    getSpaceId: () => spaceId,
    getChatId: () => chat,
    macroLimit: () => 2000,
  };
  const service = new SemanticRetrievalService(ports);
  return {
    service,
    ports,
    table,
    fields,
    view,
    cache,
    embed,
    spaceId,
    tableId,
    rows: () => rows,
    replace: (next: MemoryRecord[]) => {
      rows = next;
    },
    changeChat: () => {
      chat = "other";
    },
  };
}

async function index(f: ReturnType<typeof fixture>) {
  await f.service.scan(f.spaceId);
  await vi.waitFor(() => expect(f.service.status().running).toBe(false));
}

describe("semantic retrieval", () => {
  it("retrieves an old record outside the most recent 100 and merges its fragments", async () => {
    const f = fixture(110);
    await index(f);
    const result = await f.service.search(f.spaceId, f.view, []);
    expect(result.coverage.completed).toBe(110);
    expect(result.hits.map((hit) => hit.recordId)).toEqual(["row0"]);
    expect(result.text).toBe("Body：old promise");
  });

  it("skips a whole record that exceeds the budget and continues to later records", async () => {
    const f = fixture();
    f.replace(
      f.rows().map((row, i) => ({
        ...row,
        payload: { ...row.payload, body: i === 0 ? "old promise".repeat(30) : "brief" },
      })),
    );
    await index(f);
    const result = await f.service.search(
      f.spaceId,
      { ...f.view, semantic: { ...f.view.semantic!, characterBudget: 20 } },
      [],
    );
    expect(result.budgetSkipped).toEqual(["row0"]);
    expect(result.hits.map((hit) => hit.recordId)).toEqual(["row1"]);
    expect(result.text).toBe("Body：brief");
  });

  it("keeps compatible old vectors after an update failure and retries only explicitly", async () => {
    const f = fixture(1);
    await index(f);
    f.replace(
      f.rows().map((row) => ({ ...row, payload: { ...row.payload, body: "changed detail" } })),
    );
    f.embed.mockRejectedValue(new Error("offline"));
    await index(f);
    const calls = f.embed.mock.calls.length;
    expect(f.cache.get("row0")?.error?.message).toBe("offline");
    expect(f.cache.get("row0")?.chunks.length).toBeGreaterThan(0);
    await index(f);
    expect(f.embed).toHaveBeenCalledTimes(calls);
    await f.service.scan(f.spaceId, undefined, true);
    await vi.waitFor(() => expect(f.embed).toHaveBeenCalledTimes(calls + 1));
  });

  it("freezes the current snapshot, hides it after completion and isolates chats", async () => {
    const f = fixture();
    await index(f);
    await f.service.prepare("request", f.spaceId, []);
    expect(f.service.readMacro(f.view.name)).toContain("old promise");
    f.replace([]);
    expect(f.service.readMacro(f.view.name)).toContain("old promise");
    f.service.finish();
    expect(f.service.readMacro(f.view.name)).toBe("");
    expect(f.service.readSnapshot(f.view.name)?.state).toBe("previous");
    f.changeChat();
    expect(f.service.readSnapshot(f.view.name)).toBeUndefined();
  });

  it("discards cancelled preparation even when the request ignores abort", async () => {
    const f = fixture();
    await index(f);
    let resolve!: (vectors: Float32Array<ArrayBuffer>[]) => void;
    f.embed.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const preparation = f.service.prepare("cancelled", f.spaceId, []);
    const rejected = expect(preparation).rejects.toThrow("重新生成");
    await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
    f.service.cancel();
    resolve([new Float32Array([1, 0])]);
    await rejected;
    expect(f.service.readMacro(f.view.name)).toBe("");
  });

  it("does not publish a deleted hit when records change before rendering", async () => {
    const f = fixture(1);
    await index(f);
    f.embed.mockImplementationOnce(async () => {
      f.replace([]);
      return [new Float32Array([1, 0])];
    });
    expect((await f.service.search(f.spaceId, f.view, [])).text).toBe("");
  });

  it("shares one query vector across enabled views in the same request", async () => {
    const f = fixture();
    await index(f);
    const second = { ...f.view, name: "second" };
    vi.spyOn(f.ports, "readViews").mockReturnValue([f.view, second]);
    vi.spyOn(f.ports, "readEnabledNames").mockReturnValue([f.view.name, second.name]);
    const calls = f.embed.mock.calls.length;
    await f.service.prepare("shared", f.spaceId, []);
    expect(f.embed).toHaveBeenCalledTimes(calls + 1);
    expect(f.service.readMacro(second.name)).toBe(f.service.readMacro(f.view.name));
  });

  it("prevents publication when table configuration changes during embedding", async () => {
    const f = fixture();
    await index(f);
    f.embed.mockImplementationOnce(async () => {
      Object.assign(f.table, { semanticIndex: { ...f.table.semanticIndex, includeTitle: false } });
      return [new Float32Array([1, 0])];
    });
    await expect(f.service.prepare("changed", f.spaceId, [])).rejects.toThrow("表配置发生变化");
    expect(f.service.readMacro(f.view.name)).toBe("");
  });

  it("stopping an in-flight scan prevents it from queueing work", async () => {
    const f = fixture();
    let release!: () => void;
    f.ports.reader.listTables = () =>
      new Promise((done) => {
        release = () => done([f.table]);
      });
    const scan = f.service.scan(f.spaceId);
    f.service.stop();
    release();
    await scan;
    expect(f.service.status().pending).toBe(0);
    expect(f.embed).not.toHaveBeenCalled();
  });

  it("reports invalid display definitions in local preview", async () => {
    const f = fixture(1);
    Object.assign(f.table, { displayStrategy: { type: "template", template: "{deleted}" } });
    await expect(f.service.preview(f.spaceId, f.tableId, "row0")).rejects.toThrow("失效字段");
  });

  it("does not let a cancelled table lookup overwrite a newer request snapshot", async () => {
    const f = fixture();
    await index(f);
    let release!: () => void;
    vi.spyOn(f.ports.reader, "listTables").mockImplementationOnce(
      () =>
        new Promise((done) => {
          release = () => done([f.table]);
        }),
    );
    const oldRequest = f.service.prepare("old", f.spaceId, []);
    const rejected = expect(oldRequest).rejects.toThrow("重新生成");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await f.service.prepare("new", f.spaceId, []);
    const text = f.service.readMacro(f.view.name);
    release();
    await rejected;
    expect(f.service.readSnapshot(f.view.name)?.requestId).toBe("new");
    expect(f.service.readSnapshot(f.view.name)?.state).toBe("current");
    expect(f.service.readMacro(f.view.name)).toBe(text);
    expect(text).toContain("old promise");
  });

  it("does not requeue a changed record when stopped during its final input check", async () => {
    const f = fixture(1);
    let release!: () => void;
    f.embed.mockImplementationOnce(async (_connection, texts) => {
      f.replace(
        f.rows().map((row) => ({ ...row, payload: { ...row.payload, body: "newer content" } })),
      );
      vi.spyOn(f.ports.reader, "listFields")
        .mockResolvedValueOnce(f.fields)
        .mockImplementationOnce(
          () =>
            new Promise((done) => {
              release = () => done(f.fields);
            }),
        );
      return texts.map(() => new Float32Array([1, 0]));
    });
    await f.service.scan(f.spaceId);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    f.service.stop();
    release();
    await vi.waitFor(() => expect(f.service.status().running).toBe(false));
    expect(f.service.status().pending).toBe(0);
    expect(f.embed).toHaveBeenCalledTimes(1);
    expect(f.cache.size).toBe(0);
  });

  it("does not restart indexing after cancellation while retrieval is loading its digest", async () => {
    const f = fixture(1);
    let release!: () => void;
    vi.spyOn(f.ports.reader, "listTables")
      .mockResolvedValueOnce([f.table])
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            release = () => done([f.table]);
          }),
      );
    const target = vi.spyOn(f.ports.store, "target");
    const preparation = f.service.prepare("cancel-before-scan", f.spaceId, []);
    const rejected = expect(preparation).rejects.toThrow();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    f.service.cancel();
    f.service.stop();
    release();
    await rejected;
    expect(target).not.toHaveBeenCalled();
    expect(f.embed).not.toHaveBeenCalled();
    expect(f.service.status().pending).toBe(0);
  });

  it.each(["field", "template"] as const)(
    "indexes long display content in auto mode with a %s display strategy",
    async (type) => {
      const f = fixture(1);
      Object.assign(f.table, {
        displayStrategy:
          type === "field" ? { type, fieldId: "body" } : { type, template: "{name} — {body}" },
      });
      f.replace(
        f
          .rows()
          .map((row) => ({
            ...row,
            payload: { ...row.payload, body: "long memory detail. ".repeat(400) + "final detail" },
          })),
      );
      const chunks = await f.service.preview(f.spaceId, f.tableId, "row0");
      expect(chunks.length).toBeGreaterThan(5);
      expect(chunks.every((chunk) => Array.from(chunk.text).length <= 1000)).toBe(true);
      expect(chunks.at(-1)?.text).toContain("final detail");
      if (type === "template")
        expect(chunks.every((chunk) => chunk.text.includes("Name：Name0"))).toBe(true);
    },
  );
});
