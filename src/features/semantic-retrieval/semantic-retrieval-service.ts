import type {
  MemoryField,
  MemoryRecord,
  MemorySpaceId,
  MemoryTable,
  MemoryTableId,
  SemanticIndexConfig,
  QueryRecordsInput,
} from "../memory/index.ts";
import type { MemorySpaceReader } from "../memory/index.ts";
import { createReadTimeDisplayTextResolver } from "../memory/index.ts";
import { buildMemorySpaceTableDigest } from "../agent/index.ts";
import type { MemoryView } from "../macros/memory-views.ts";
import { planMemoryViewQuery, resolveViewReferenceLabels } from "../macros/memory-view-query.ts";
import { renderMemoryViewSnapshot } from "../macros/memory-view-render.ts";
import type { EmbeddingConnection } from "../settings/plugin-settings.ts";

export interface SemanticChunk {
  readonly text: string;
  readonly fieldIds: readonly string[];
  readonly position: number;
  readonly inputHash: string;
}
export interface VectorChunk extends SemanticChunk {
  readonly vector: Float32Array;
}
export interface VectorRecord {
  readonly memorySpaceId: MemorySpaceId;
  readonly tableId: MemoryTableId;
  readonly recordId: string;
  readonly fingerprint: string;
  readonly inputHash: string;
  readonly chunks: readonly VectorChunk[];
  readonly updatedAt: string;
  readonly error?: {
    readonly inputHash: string;
    readonly message: string;
    readonly parsing: boolean;
  };
}
export interface VectorIndex {
  readonly memorySpaceId: MemorySpaceId;
  readonly tableId: MemoryTableId;
  readonly fingerprint: string;
}
export interface SemanticVectorStore {
  list(spaceId: MemorySpaceId, tableId: MemoryTableId): Promise<readonly VectorRecord[]>;
  put(record: VectorRecord): Promise<void>;
  target(index: VectorIndex): Promise<void>;
  remove(
    spaceId: MemorySpaceId,
    tableId: MemoryTableId,
    recordIds: readonly string[],
  ): Promise<void>;
  clear(spaceId: MemorySpaceId, tableId?: MemoryTableId): Promise<void>;
}
export interface SemanticMessage {
  readonly name: string;
  readonly text: string;
}
export interface SemanticSearchResult {
  readonly text: string;
  readonly queryText: string;
  readonly hits: readonly {
    readonly recordId: string;
    readonly score: number;
    readonly chunkText: string;
  }[];
  readonly coverage: {
    readonly total: number;
    readonly completed: number;
    readonly pending: number;
    readonly failed: number;
    readonly empty: number;
  };
  readonly budgetSkipped: readonly string[];
}
export interface SemanticSnapshot {
  readonly state: "preparing" | "current" | "previous" | "error";
  readonly requestId: string;
  readonly result?: SemanticSearchResult;
  readonly error?: string;
}
export interface SemanticRetrievalPorts {
  readonly reader: MemorySpaceReader;
  readonly candidates: (
    spaceId: MemorySpaceId,
    query: QueryRecordsInput,
  ) => Promise<readonly MemoryRecord[]>;
  readonly listRecords: (
    spaceId: MemorySpaceId,
    tableId: MemoryTableId,
  ) => Promise<readonly MemoryRecord[]>;
  readonly store: SemanticVectorStore;
  readonly embed: (
    connection: EmbeddingConnection,
    texts: readonly string[],
    signal: AbortSignal,
  ) => Promise<readonly Float32Array[]>;
  readonly readConnection: () => EmbeddingConnection | undefined;
  readonly readViews: () => readonly MemoryView[];
  readonly readChatViews: () => readonly MemoryView[];
  readonly readEnabledNames: () => readonly string[];
  readonly getSpaceId: () => MemorySpaceId | undefined;
  readonly getChatId: () => string | undefined;
  readonly macroLimit: () => number;
}

export function automaticSemanticConfig(): SemanticIndexConfig {
  return { enabled: true, mode: "auto", includeTitle: true, contextFieldIds: [], groups: [] };
}

async function hash(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function cosineSimilarity(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length || left.length === 0) throw new Error("向量维度不匹配");
  let dot = 0,
    a = 0,
    b = 0;
  for (let i = 0; i < left.length; i++) {
    dot += left[i]! * right[i]!;
    a += left[i]! ** 2;
    b += right[i]! ** 2;
  }
  if (a === 0 || b === 0) throw new Error("Embedding 返回了零向量");
  return dot / Math.sqrt(a * b);
}

export class SemanticRetrievalService {
  readonly #ports: SemanticRetrievalPorts;
  readonly #queue = new Map<
    string,
    { spaceId: MemorySpaceId; tableId: MemoryTableId; recordId: string }
  >();
  #controller = new AbortController();
  #working = false;
  #completed = 0;
  #errors = new Map<string, string>();
  #snapshots = new Map<string, SemanticSnapshot>();
  #snapshotSignature: string | undefined;
  #request: { id: string; signature: string; controller: AbortController } | undefined;
  constructor(ports: SemanticRetrievalPorts) {
    this.#ports = ports;
  }

  status(): {
    running: boolean;
    pending: number;
    completed: number;
    errors: readonly { recordId: string; message: string }[];
  } {
    return {
      running: this.#working,
      pending: this.#queue.size,
      completed: this.#completed,
      errors: [...this.#errors].map(([recordId, message]) => ({ recordId, message })),
    };
  }
  readSnapshot(name: string): SemanticSnapshot | undefined {
    return this.#snapshotSignature === this.#signature() ? this.#snapshots.get(name) : undefined;
  }
  readMacro(name: string): string {
    if (!this.#request || this.#request.signature !== this.#signature()) return "";
    const snapshot = this.#snapshots.get(name);
    return snapshot?.state === "current" && snapshot.requestId === this.#request.id
      ? snapshot.result!.text
      : "";
  }
  finish(): void {
    this.#request?.controller.abort();
    this.#request = undefined;
    this.#snapshots = new Map(
      [...this.#snapshots].map(([name, snapshot]) => [
        name,
        snapshot.state === "current"
          ? { ...snapshot, state: "previous" }
          : snapshot.state === "preparing"
            ? { ...snapshot, state: "error", error: "本次生成已取消" }
            : snapshot,
      ]),
    );
  }
  cancel(): void {
    this.finish();
  }
  stop(): void {
    this.#controller.abort();
    this.#controller = new AbortController();
    this.#queue.clear();
  }
  async clear(spaceId: MemorySpaceId, tableId?: MemoryTableId): Promise<void> {
    this.stop();
    await this.#ports.store.clear(spaceId, tableId);
  }
  #signature(): string {
    return JSON.stringify([
      this.#ports.getChatId(),
      this.#ports.getSpaceId(),
      this.#ports.readConnection(),
      this.#ports.readViews(),
      this.#ports.readChatViews(),
      this.#ports.readEnabledNames(),
      this.#ports.macroLimit(),
    ]);
  }
  #connection(): EmbeddingConnection {
    const connection = this.#ports.readConnection();
    if (!connection || !connection.baseUrl.trim() || !connection.model.trim())
      throw new Error("请先配置 Embedding 连接");
    return connection;
  }
  async #target(table: MemoryTable): Promise<string> {
    const connection = this.#connection();
    const fields = await this.#ports.reader.listFields(table.memorySpaceId, table.id);
    const config = table.semanticIndex;
    if (!config?.enabled) throw new Error(`表「${table.name}」尚未启用语义索引`);
    return hash(
      JSON.stringify([
        connection.baseUrl,
        connection.model,
        connection.dimensions,
        connection.maxInputChars,
        config.mode,
        config.includeTitle,
        config.contextFieldIds,
        config.groups.map(({ fieldIds, split }) => ({ fieldIds, split })),
        table.displayStrategy,
        fields.filter((field) => field.enabled).map(({ id, name, type }) => ({ id, name, type })),
        "characters-v2:1000:100",
      ]),
    );
  }
  async preview(
    spaceId: MemorySpaceId,
    tableId: MemoryTableId,
    recordId: string,
    config?: SemanticIndexConfig,
  ): Promise<readonly SemanticChunk[]> {
    const table = (await this.#ports.reader.listTables(spaceId)).find(
      (row) => row.id === tableId && row.enabled,
    );
    if (!table) throw new Error("索引表不存在或已停用");
    const record = (await this.#ports.listRecords(spaceId, tableId)).find(
      (row) => row.id === recordId,
    );
    if (!record) throw new Error("记忆记录已不存在");
    return this.#chunks({ ...table, semanticIndex: config ?? table.semanticIndex }, record);
  }
  async #fieldText(
    spaceId: MemorySpaceId,
    field: MemoryField,
    record: MemoryRecord,
  ): Promise<string> {
    const value = record.payload[field.id];
    if (value === undefined || value === null || value === "") return "";
    if (field.type === "single_reference" || field.type === "multi_reference") {
      const table = (await this.#ports.reader.listTables(spaceId)).find(
        (row) => row.id === field.referenceTableId && row.enabled,
      );
      if (!table) throw new Error(`引用字段「${field.name}」的目标表不存在或已停用`);
      const records = await this.#ports.candidates(spaceId, {
        tableId: table.id,
        paging: { page: 1, pageSize: 100 },
      });
      const ids = Array.isArray(value) ? value : [String(value)];
      const targets = ids.map((id) => {
        const target = records.find((row) => row.id === id);
        if (!target) throw new Error(`引用字段「${field.name}」存在失效引用`);
        return target;
      });
      return (await Promise.all(targets.map((target) => this.#display(target)))).join("、");
    }
    return Array.isArray(value)
      ? value.join("、")
      : typeof value === "boolean"
        ? value
          ? "是"
          : "否"
        : String(value);
  }
  async #chunks(table: MemoryTable, record: MemoryRecord): Promise<readonly SemanticChunk[]> {
    const config = table.semanticIndex;
    if (!config?.enabled) throw new Error("表尚未启用语义索引");
    const fields = (await this.#ports.reader.listFields(table.memorySpaceId, table.id)).filter(
      (field) => field.enabled,
    );
    const shortFields = fields.filter((field) => field.type !== "long_text");
    const groups =
      config.mode === "auto"
        ? [
            {
              name: "基本资料",
              fieldIds: shortFields.map((field) => field.id),
              split: "paragraph" as const,
            },
            ...fields
              .filter((field) => field.type === "long_text")
              .map((field) => ({
                name: field.name,
                fieldIds: [field.id],
                split: "paragraph" as const,
              })),
          ]
        : config.groups;
    const used = new Set<string>();
    for (const group of groups)
      for (const id of group.fieldIds) {
        if (used.has(id)) throw new Error("同一内容字段不能属于多个片段组");
        used.add(id);
      }
    const textById = new Map<string, string>();
    for (const id of new Set([
      ...config.contextFieldIds,
      ...groups.flatMap((group) => group.fieldIds),
    ])) {
      const field = fields.find((item) => item.id === id);
      if (!field) throw new Error(`片段配置引用了不存在或停用的字段：${id}`);
      const text = await this.#fieldText(table.memorySpaceId, field, record);
      textById.set(id, text ? `${field.name}：${text}` : "");
    }
    let title = config.includeTitle ? (await this.#display(record)).trim() : "";
    // 自动模式将长文本显示字段保留在正文组中，公共标题只保留显示策略中的短字段。
    if (config.mode === "auto" && config.includeTitle && table.displayStrategy) {
      const displayIds =
        table.displayStrategy.type === "field"
          ? [table.displayStrategy.fieldId]
          : [...table.displayStrategy.template.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]!);
      if (
        displayIds.some((id) =>
          fields.some((field) => field.id === id && field.type === "long_text"),
        )
      ) {
        title = displayIds
          .filter((id) => fields.some((field) => field.id === id && field.type !== "long_text"))
          .map((id) => textById.get(id)!)
          .filter(Boolean)
          .join("\n");
      }
    }
    const context = [title, ...config.contextFieldIds.map((id) => textById.get(id)!)]
      .filter(Boolean)
      .join("\n");
    const maximum = this.#connection().maxInputChars;
    if (Array.from(context).length > Math.min(600, maximum / 2))
      throw new Error(`记录「${record.displayText}」的公共上下文过长`);
    const targetLength = Math.min(1000, maximum) - Array.from(context).length - 1;
    const chunks: SemanticChunk[] = [];
    for (const group of groups) {
      const body = group.fieldIds
        .map((id) => textById.get(id)!)
        .filter((text) => Boolean(text) && !context.split("\n").includes(text))
        .join("\n");
      if (!body) continue;
      const groupContext = context
        .split("\n")
        .filter((line) => !group.fieldIds.some((id) => String(record.payload[id] ?? "") === line))
        .join("\n");
      const complete = groupContext && body !== groupContext ? `${groupContext}\n${body}` : body;
      const pieces: string[] = [];
      if (group.split === "whole") {
        if (Array.from(complete).length > maximum)
          throw new Error(`记录「${record.displayText}」分组「${group.name}」超过输入字符上限`);
        pieces.push(complete);
      } else {
        const chars = Array.from(body);
        for (let offset = 0; offset < chars.length;) {
          let end = Math.min(chars.length, offset + targetLength);
          if (end < chars.length) {
            const section = chars.slice(offset, end).join("");
            const boundary = Math.max(
              section.lastIndexOf("\n"),
              section.lastIndexOf("。"),
              section.lastIndexOf(". "),
            );
            if (boundary > targetLength / 2)
              end = offset + Array.from(section.slice(0, boundary + 1)).length;
          }
          const piece = chars.slice(offset, end).join("");
          pieces.push(groupContext && piece !== groupContext ? `${groupContext}\n${piece}` : piece);
          if (end === chars.length) break;
          offset = Math.max(offset + 1, end - Math.min(100, Math.floor(targetLength / 5)));
        }
      }
      for (const text of pieces)
        chunks.push({
          text,
          fieldIds: group.fieldIds,
          position: chunks.length,
          inputHash: await hash(text),
        });
    }
    return chunks;
  }

  async #display(record: MemoryRecord): Promise<string> {
    const tables = await this.#ports.reader.listTables(record.memorySpaceId);
    return createReadTimeDisplayTextResolver(
      {
        getTable: async (id) => tables.find((table) => table.id === id),
        getFields: (id) => this.#ports.reader.listFields(record.memorySpaceId, id),
        findRecord: async (tableId, recordId) =>
          (await this.#ports.listRecords(record.memorySpaceId, tableId)).find(
            (row) => row.id === recordId,
          ),
      },
      true,
    )(record);
  }

  async scan(
    spaceId: MemorySpaceId,
    tableIds?: readonly MemoryTableId[],
    retry = false,
    requestSignal?: AbortSignal,
  ): Promise<void> {
    const signal = requestSignal
      ? AbortSignal.any([this.#controller.signal, requestSignal])
      : this.#controller.signal;
    const tables = (await this.#ports.reader.listTables(spaceId)).filter(
      (table) =>
        table.enabled && table.semanticIndex?.enabled && (!tableIds || tableIds.includes(table.id)),
    );
    for (const table of tables) {
      if (signal.aborted) return;
      const fingerprint = await this.#target(table);
      if (signal.aborted) return;
      await this.#ports.store.target({ memorySpaceId: spaceId, tableId: table.id, fingerprint });
      const rows = await this.#ports.listRecords(spaceId, table.id);
      const cache = await this.#ports.store.list(spaceId, table.id);
      const existing = new Map(cache.map((row) => [row.recordId, row]));
      if (signal.aborted) return;
      await this.#ports.store.remove(
        spaceId,
        table.id,
        cache
          .filter((row) => !rows.some((record) => record.id === row.recordId))
          .map((row) => row.recordId),
      );
      for (const record of rows) {
        if (signal.aborted) return;
        let chunks: readonly SemanticChunk[];
        try {
          chunks = await this.#chunks(table, record);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.#errors.set(record.id, message);
          if (signal.aborted) return;
          await this.#ports.store.put({
            memorySpaceId: spaceId,
            tableId: table.id,
            recordId: record.id,
            fingerprint,
            inputHash: "invalid",
            chunks: [],
            updatedAt: new Date().toISOString(),
            error: { inputHash: "invalid", message, parsing: true },
          });
          continue;
        }
        const inputHash = await hash(JSON.stringify(chunks.map((chunk) => chunk.inputHash)));
        if (signal.aborted) return;
        const previous = existing.get(record.id);
        if (
          previous?.fingerprint === fingerprint &&
          previous.inputHash === inputHash &&
          (!previous.error || !retry)
        )
          continue;
        this.#queue.set(JSON.stringify([spaceId, table.id, record.id]), {
          spaceId,
          tableId: table.id,
          recordId: record.id,
        });
      }
    }
    void this.#drain();
  }

  async #drain(): Promise<void> {
    if (this.#working) return;
    this.#working = true;
    const signal = this.#controller.signal;
    try {
      while (this.#queue.size > 0 && !signal.aborted) {
        const [key, job] = this.#queue.entries().next().value!;
        this.#queue.delete(key);
        try {
          await this.#update(job.spaceId, job.tableId, job.recordId, signal);
          this.#errors.delete(job.recordId);
          this.#completed++;
        } catch (error) {
          if (!signal.aborted)
            this.#errors.set(job.recordId, error instanceof Error ? error.message : String(error));
        }
      }
    } finally {
      this.#working = false;
      if (this.#queue.size > 0) void this.#drain();
    }
  }

  async #update(
    spaceId: MemorySpaceId,
    tableId: MemoryTableId,
    recordId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const table = (await this.#ports.reader.listTables(spaceId)).find(
      (row) => row.id === tableId && row.enabled && row.semanticIndex?.enabled,
    );
    if (!table) return;
    const fingerprint = await this.#target(table);
    const record = (await this.#ports.listRecords(spaceId, tableId)).find(
      (row) => row.id === recordId,
    );
    if (!record) return;
    const chunks = await this.#chunks(table, record);
    const inputHash = await hash(JSON.stringify(chunks.map((chunk) => chunk.inputHash)));
    const previous = (await this.#ports.store.list(spaceId, tableId)).find(
      (row) => row.recordId === recordId && row.fingerprint === fingerprint,
    );
    const reused = new Map(previous?.chunks.map((chunk) => [chunk.inputHash, chunk.vector]));
    const missing = chunks.filter((chunk) => !reused.has(chunk.inputHash));
    let vectors: readonly Float32Array[];
    try {
      vectors = missing.length
        ? await this.#ports.embed(
            this.#connection(),
            missing.map((chunk) => chunk.text),
            signal,
          )
        : [];
    } catch (error) {
      if (signal.aborted) throw error;
      const targetTable = (await this.#ports.reader.listTables(spaceId)).find(
        (row) => row.id === tableId && row.enabled && row.semanticIndex?.enabled,
      );
      const targetRecord = (await this.#ports.listRecords(spaceId, tableId)).find(
        (row) => row.id === recordId,
      );
      if (
        signal.aborted ||
        !targetTable ||
        !targetRecord ||
        (await this.#target(targetTable)) !== fingerprint
      )
        throw error;
      const latestChunks = await this.#chunks(targetTable, targetRecord);
      if ((await hash(JSON.stringify(latestChunks.map((chunk) => chunk.inputHash)))) !== inputHash)
        throw error;
      if (signal.aborted) throw error;
      await this.#ports.store.put({
        memorySpaceId: spaceId,
        tableId,
        recordId,
        fingerprint,
        inputHash,
        chunks: previous?.chunks ?? [],
        updatedAt: new Date().toISOString(),
        error: {
          inputHash,
          message: error instanceof Error ? error.message : String(error),
          parsing: false,
        },
      });
      throw error;
    }
    if (signal.aborted) return;
    const currentTable = (await this.#ports.reader.listTables(spaceId)).find(
      (row) => row.id === tableId && row.enabled && row.semanticIndex?.enabled,
    );
    const current = (await this.#ports.listRecords(spaceId, tableId)).find(
      (row) => row.id === recordId,
    );
    if (!currentTable || !current || (await this.#target(currentTable)) !== fingerprint) return;
    const currentChunks = await this.#chunks(currentTable, current);
    const currentInputHash = await hash(
      JSON.stringify(currentChunks.map((chunk) => chunk.inputHash)),
    );
    if (signal.aborted) return;
    if (currentInputHash !== inputHash) {
      this.#queue.set(JSON.stringify([spaceId, tableId, recordId]), { spaceId, tableId, recordId });
      return;
    }
    missing.forEach((chunk, index) => reused.set(chunk.inputHash, vectors[index]!));
    if (signal.aborted) return;
    await this.#ports.store.put({
      memorySpaceId: spaceId,
      tableId,
      recordId,
      fingerprint,
      inputHash,
      chunks: chunks.map((chunk) => ({ ...chunk, vector: reused.get(chunk.inputHash)! })),
      updatedAt: new Date().toISOString(),
    });
  }

  async search(
    spaceId: MemorySpaceId,
    view: MemoryView,
    messages: readonly SemanticMessage[],
  ): Promise<SemanticSearchResult> {
    return this.#search(spaceId, view, messages, new AbortController().signal, new Map());
  }
  async #search(
    spaceId: MemorySpaceId,
    view: MemoryView,
    messages: readonly SemanticMessage[],
    signal: AbortSignal,
    queryVectors: Map<string, Promise<readonly Float32Array[]>>,
  ): Promise<SemanticSearchResult> {
    if (view.selection !== "semantic" || !view.semantic) throw new Error("请选择有效的语义视图");
    const options = view.semantic;
    const connection = this.#connection();
    const queryMaximum = Math.min(4000, connection.maxInputChars);
    const source =
      options.querySource === "fixed"
        ? options.fixedText
        : messages
            .slice(-options.recentMessages)
            .map((message) => `${message.name}：${message.text}`)
            .join("\n");
    const queryText =
      options.querySource === "fixed" ? source : Array.from(source).slice(-queryMaximum).join("");
    if (!queryText.trim()) throw new Error(`视图「${view.name}」的检索文本为空`);
    if (Array.from(queryText).length > queryMaximum)
      throw new Error(`固定检索文本超过 ${queryMaximum} 字符上限`);
    const digest = await buildMemorySpaceTableDigest(this.#ports.reader, spaceId);
    const plan = planMemoryViewQuery(view, digest);
    if (!plan) throw new Error(`语义视图「${view.name}」的表或字段已失效`);
    const table = (await this.#ports.reader.listTables(spaceId)).find(
      (row) => row.id === plan.table.id,
    )!;
    const fingerprint = await this.#target(table);
    signal.throwIfAborted();
    await this.scan(spaceId, [table.id], false, signal);
    signal.throwIfAborted();
    const candidates = await this.#ports.candidates(spaceId, {
      ...plan.query,
      fieldIds: undefined,
    });
    const cache = new Map(
      (await this.#ports.store.list(spaceId, table.id))
        .filter((row) => row.fingerprint === fingerprint)
        .map((row) => [row.recordId, row]),
    );
    const coverage = { total: candidates.length, completed: 0, pending: 0, failed: 0, empty: 0 };
    const usable: VectorRecord[] = [];
    for (const record of candidates) {
      const row = cache.get(record.id);
      if (!row) {
        coverage.pending++;
        continue;
      }
      if (row.error) coverage.failed++;
      if (row.error?.parsing || (row.error && !row.chunks.length)) continue;
      if (!row.chunks.length) {
        coverage.empty++;
        continue;
      }
      let currentChunks: readonly SemanticChunk[];
      try {
        currentChunks = await this.#chunks(table, record);
      } catch {
        coverage.failed++;
        continue;
      }
      usable.push(row);
      coverage.completed++;
      if (
        (await hash(JSON.stringify(currentChunks.map((chunk) => chunk.inputHash)))) !==
        (await hash(JSON.stringify(row.chunks.map((chunk) => chunk.inputHash))))
      )
        coverage.pending++;
    }
    const emptyResult = { text: "", queryText, hits: [], coverage, budgetSkipped: [] };
    if (!usable.length) {
      if (coverage.pending || coverage.failed)
        throw new Error(
          `视图「${view.name}」有 ${coverage.total} 条候选，但没有可用索引；请同步索引或重试失败项`,
        );
      return emptyResult;
    }
    let query = queryVectors.get(queryText);
    if (!query) {
      query = this.#ports.embed(connection, [queryText], signal);
      queryVectors.set(queryText, query);
    }
    const vector = (await query)[0]!;
    const ranked = usable
      .map((row) => {
        const chunks = row.chunks.map((chunk) => ({
          score: cosineSimilarity(vector, chunk.vector),
          chunkText: chunk.text,
        }));
        chunks.sort((a, b) => b.score - a.score);
        return { recordId: row.recordId, ...chunks[0]! };
      })
      .filter((hit) => options.minimumScore === null || hit.score >= options.minimumScore)
      .sort((a, b) => b.score - a.score || a.recordId.localeCompare(b.recordId));
    const fresh = new Map(
      (await this.#ports.candidates(spaceId, { ...plan.query, fieldIds: undefined })).map((row) => [
        row.id as string,
        row,
      ]),
    );
    const labels = await resolveViewReferenceLabels(
      this.#ports.reader,
      spaceId,
      digest,
      plan.table,
      [...fresh.values()],
      view.projection,
    );
    const hits: typeof ranked = [],
      lines: string[] = [],
      budgetSkipped: string[] = [];
    const budget = Math.min(options.characterBudget, this.#ports.macroLimit());
    for (const hit of ranked) {
      const record = fresh.get(hit.recordId);
      if (!record) continue;
      const text = renderMemoryViewSnapshot({
        view,
        fields: plan.table.fields,
        records: [record],
        referenceLabels: labels,
        limit: Number.MAX_SAFE_INTEGER,
      });
      if (!text) continue;
      if (lines.join("\n").length + (lines.length ? 1 : 0) + text.length > budget) {
        budgetSkipped.push(hit.recordId);
        continue;
      }
      lines.push(text);
      hits.push(hit);
      if (hits.length >= (view.limit ?? 100)) break;
    }
    return { text: lines.join("\n"), queryText, hits, coverage, budgetSkipped };
  }

  async prepare(
    requestId: string,
    spaceId: MemorySpaceId,
    messages: readonly SemanticMessage[],
  ): Promise<void> {
    this.cancel();
    const request = {
      id: requestId,
      signature: this.#signature(),
      controller: new AbortController(),
    };
    this.#request = request;
    this.#snapshotSignature = request.signature;
    const views = new Map(this.#ports.readViews().map((view) => [view.name, view]));
    for (const view of this.#ports.readChatViews()) views.set(view.name, view);
    const prepared = new Map<string, SemanticSnapshot>();
    const queries = new Map<string, Promise<readonly Float32Array[]>>();
    const targets = new Map<MemoryTableId, string>();
    try {
      for (const name of this.#ports.readEnabledNames()) {
        if (this.#request !== request || request.controller.signal.aborted)
          throw new Error("语义请求已取消，请重新生成");
        const view = views.get(name);
        if (!view) {
          this.#snapshots.set(name, { state: "error", requestId, error: "启用的语义视图已不存在" });
          throw new Error(`本聊天启用的语义视图「${name}」已不存在`);
        }
        if (view.selection !== "semantic") continue;
        this.#snapshots.set(name, { state: "preparing", requestId });
        const table = (await this.#ports.reader.listTables(spaceId)).find(
          (row) => row.key === view.tableKey && row.enabled,
        );
        if (this.#request !== request || request.controller.signal.aborted)
          throw new Error("语义请求已取消，请重新生成");
        if (!table) throw new Error(`语义视图「${name}」的表已失效`);
        targets.set(table.id, await this.#target(table));
        if (this.#request !== request || request.controller.signal.aborted)
          throw new Error("语义请求已取消，请重新生成");
        try {
          const result = await this.#search(
            spaceId,
            view,
            messages,
            request.controller.signal,
            queries,
          );
          prepared.set(name, { state: "current", requestId, result });
        } catch (error) {
          if (this.#request === request)
            this.#snapshots.set(name, {
              state: "error",
              requestId,
              error: error instanceof Error ? error.message : String(error),
            });
          request.controller.abort();
          throw error;
        }
      }
      const currentTables = await this.#ports.reader.listTables(spaceId);
      for (const [tableId, fingerprint] of targets) {
        const table = currentTables.find((row) => row.id === tableId && row.enabled);
        if (!table || (await this.#target(table)) !== fingerprint)
          throw new Error("语义准备期间表配置发生变化，请重新生成");
      }
      if (
        this.#request !== request ||
        request.controller.signal.aborted ||
        request.signature !== this.#signature()
      )
        throw new Error("语义准备期间聊天或配置发生变化，请重新生成");
      for (const [name, result] of prepared) this.#snapshots.set(name, result);
    } catch (error) {
      if (this.#request === request) {
        for (const [name, snapshot] of this.#snapshots) {
          if (snapshot.requestId === requestId && snapshot.state === "preparing")
            this.#snapshots.set(name, {
              state: "error",
              requestId,
              error: error instanceof Error ? error.message : String(error),
            });
        }
      }
      request.controller.abort();
      throw error;
    }
  }
}
