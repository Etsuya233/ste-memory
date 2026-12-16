import { validateHistorySettings, type HistorySettings } from "../memory-history/history.ts";
import { parseRerankSettings, type RerankSettings } from "./rerank-settings.ts";
import {
  hasSemanticSource,
  validateMemoryMacro,
  type MemoryMacro,
} from "../macros/macro-expression.ts";
import type { EntryPlacement, PluginSettings, SettingsStore } from "./plugin-settings.ts";
import { parseEmbeddingConnection, type EmbeddingConnection } from "./embedding-connection.ts";

interface SettingsDependencies {
  readonly store: SettingsStore;
  readonly syncToCurrentChat: () => Promise<unknown>;
  readonly refreshMemoryMacros: () => Promise<void>;
  readonly refreshAgentMacros: () => Promise<void>;
  readonly writeChatScopeMacros: (macros: readonly MemoryMacro[]) => Promise<void> | void;
  readonly refreshVectorIndex: () => Promise<void>;
  readonly wakeVectorQueue: () => void;
  readonly trimHistory?: (limit: number) => Promise<void>;
  readonly refreshAutoFill?: () => void;
  readonly validateMacros: (
    macros: readonly MemoryMacro[],
    previous: readonly MemoryMacro[],
  ) => Promise<readonly MemoryMacro[]>;
  readonly getChatScopeMacros: () => readonly MemoryMacro[];
  readonly getChatContext: () => string;
}

export class SettingsService {
  #historyTrimPending = false;
  private readonly dependencies: SettingsDependencies;

  constructor(dependencies: SettingsDependencies) {
    this.dependencies = dependencies;
  }

  read(): PluginSettings {
    return this.dependencies.store.read();
  }

  save(settings: PluginSettings): void {
    this.dependencies.store.write(settings);
    this.dependencies.refreshAutoFill?.();
  }

  /** 全量覆盖只更新历史保留策略，避免导入或撤销时提前删除历史。 */
  async applySettings(settings: PluginSettings): Promise<{ refreshFailed: boolean }> {
    const previous = this.read();
    this.dependencies.store.write(settings);
    this.#historyTrimPending = false;
    const deps = this.dependencies;
    const jobs = [
      () => deps.refreshAutoFill?.(),
      () => deps.refreshMemoryMacros(),
      () => deps.refreshAgentMacros(),
      () => deps.refreshVectorIndex(),
    ];
    if (settings.enabled && !previous.enabled) {
      jobs.push(async () => {
        await deps.syncToCurrentChat();
      });
    }
    if (settings.enabled && !settings.vectorQueuePaused) {
      jobs.push(() => deps.wakeVectorQueue());
    }
    const results = await Promise.allSettled(jobs.map(async (job) => job()));
    return { refreshFailed: results.some((result) => result.status === "rejected") };
  }

  async setHistorySettings(history: HistorySettings): Promise<void> {
    validateHistorySettings(history);
    const previous = this.read();
    this.save({ ...previous, history });
    if (history.limit < previous.history.limit) {
      await this.trimHistoryVersions();
    }
  }

  get historyTrimPending(): boolean {
    return this.#historyTrimPending;
  }

  async trimHistoryVersions(): Promise<void> {
    this.#historyTrimPending = true;
    try {
      await this.dependencies.trimHistory?.(this.read().history.limit);
      this.#historyTrimPending = false;
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`历史版本清理失败：${detail}`, { cause });
    }
  }

  async setPluginEnabled(enabled: boolean): Promise<void> {
    this.save({ ...this.read(), enabled });
    // 设置先保存，各服务随后读取同一份新值；停用时注销宏并停止业务，已提交快照继续保存。
    const changes: Promise<unknown>[] = [];
    if (enabled) {
      changes.push(this.dependencies.syncToCurrentChat());
    }
    changes.push(
      this.dependencies.refreshMemoryMacros(),
      this.dependencies.refreshAgentMacros(),
      this.dependencies.refreshVectorIndex(),
    );
    await Promise.all(changes);
  }

  async setEmbeddingConnection(connection: EmbeddingConnection | undefined): Promise<void> {
    this.save({ ...this.read(), embeddingConnection: parseEmbeddingConnection(connection) });
    await this.dependencies.refreshVectorIndex();
  }

  setVectorQueuePaused(vectorQueuePaused: boolean): void {
    this.dependencies.store.write({ ...this.read(), vectorQueuePaused });
    if (!vectorQueuePaused) {
      this.dependencies.wakeVectorQueue();
    }
  }

  async setRerankSettings(rerank: RerankSettings): Promise<void> {
    this.save({ ...this.read(), rerank: parseRerankSettings(rerank) });
    await this.dependencies.refreshMemoryMacros();
  }

  async setMacroName(macroName: string): Promise<void> {
    this.save({ ...this.read(), macroName });
    await this.dependencies.refreshMemoryMacros();
  }

  async setMacroLimit(macroLimit: number): Promise<void> {
    this.save({ ...this.read(), macroLimit });
    await this.dependencies.refreshMemoryMacros();
  }

  async setMacros(macros: readonly MemoryMacro[]): Promise<void> {
    for (const macro of macros) {
      validateMemoryMacro(macro);
    }
    if (new Set(macros.map((macro) => macro.name)).size !== macros.length) {
      throw new Error("宏名称重复");
    }
    const previous = this.read().macros;
    const classified = await this.dependencies.validateMacros(macros, previous);
    const normalized = classified.map((macro) => ({
      ...macro,
      enabled:
        !previous.some((item) => item.id === macro.id) && hasSemanticSource(macro)
          ? false
          : macro.enabled,
    }));
    this.save({ ...this.read(), macros: normalized });
    await this.dependencies.refreshMemoryMacros();
  }

  async setChatScopeMacros(macros: readonly MemoryMacro[]): Promise<void> {
    const context = this.dependencies.getChatContext();
    for (const macro of macros) {
      validateMemoryMacro(macro);
    }
    if (new Set(macros.map((macro) => macro.name)).size !== macros.length) {
      throw new Error("宏名称重复");
    }
    const previous = this.dependencies.getChatScopeMacros();
    const classified = await this.dependencies.validateMacros(macros, previous);
    const normalized = classified.map((macro) => ({
      ...macro,
      enabled:
        !previous.some((item) => item.id === macro.id) && hasSemanticSource(macro)
          ? false
          : macro.enabled,
    }));
    if (context !== this.dependencies.getChatContext()) {
      throw new Error("对话已切换，未保存原对话的宏草稿");
    }
    await this.dependencies.writeChatScopeMacros(normalized);
    await this.dependencies.refreshMemoryMacros();
  }

  setAppearance(appearance: PluginSettings["appearance"]): void {
    this.dependencies.store.write({ ...this.read(), appearance });
  }

  setEntryPlacement(entryPlacement: EntryPlacement): void {
    this.save({ ...this.read(), entryPlacement });
  }
}
