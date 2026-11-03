import type { MemorySpaceBackup } from "../backup/index.ts";
import type {
  ChatFileTarget,
  ChatSnapshotPersistence,
} from "../chat-mirror/chat-snapshot-persistence.ts";
import type { CheckpointStore } from "./checkpoint-store.ts";
import { localCheckpointPayload } from "./checkpoint-store.ts";
import {
  capturePrefix,
  prefixCompatible,
  encodeCheckpoint,
  decodeCheckpoint,
  type PrefixMessage,
} from "./checkpoint-codec.ts";
import {
  retainCheckpoints,
  type CheckpointEntry,
  type CheckpointPayload,
  type CheckpointSettings,
  type ChatPrefix,
  type CheckpointState,
} from "./checkpoint-model.ts";

export interface CheckpointView {
  readonly entry: CheckpointEntry;
  readonly compatible: boolean;
  readonly locations: readonly ("chat" | "local")[];
}
export interface CheckpointPreview {
  readonly id: string;
  readonly entry: CheckpointEntry;
  readonly snapshot: MemorySpaceBackup;
  readonly token: object;
}
interface CapturedContext {
  readonly target: ChatFileTarget;
  readonly generation: number;
  readonly snapshot: MemorySpaceBackup;
  readonly state: CheckpointState;
  readonly messages: readonly PrefixMessage[];
}
interface CheckpointPorts {
  readonly persistence: ChatSnapshotPersistence;
  readonly store: CheckpointStore;
  readonly settings: () => CheckpointSettings;
  readonly target: () => ChatFileTarget | undefined;
  readonly generation: () => number;
  readonly messages: () => readonly PrefixMessage[];
  readonly assertWritable: () => void;
  readonly restore: (
    snapshot: MemorySpaceBackup,
    prefix: ChatPrefix,
    pointId: string,
    branch: boolean,
  ) => Promise<unknown>;
  readonly createId: () => string;
  readonly now: () => string;
}
interface PreparedCheckpoint {
  readonly context: CapturedContext;
  readonly entry: CheckpointEntry;
  readonly payload: CheckpointPayload;
  readonly binary: Uint8Array<ArrayBuffer>;
  localDone: boolean;
  chatDone: boolean;
}
interface UncompressedCheckpoint {
  readonly context: CapturedContext;
  readonly id: string;
  readonly label: string | null;
  readonly reason: CheckpointEntry["reason"];
  readonly includesRevisionHistory: boolean;
  readonly createdAt: string;
}

/** 目录与双处存储使用同一份固定快照；失败重试沿用点身份及压缩载荷。 */
export class CheckpointService {
  private readonly listeners = new Set<() => void>();
  private readonly pending = new Map<string, PreparedCheckpoint>();
  private readonly uncompressed = new Map<string, UncompressedCheckpoint>();
  private readonly errors = new Map<string, string>();
  private readonly taskPrefixes = new Map<string, { generation: number; prefix: ChatPrefix }>();
  private readonly previews = new WeakMap<
    object,
    {
      context: CapturedContext;
      source?: { identity: string; lineageId: string };
      entry: CheckpointEntry;
    }
  >();
  private busy = false;
  private restoring: { identity: string; generation: number } | undefined;
  private readonly ports: CheckpointPorts;
  constructor(ports: CheckpointPorts) {
    this.ports = ports;
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
  error(): string | undefined {
    return this.errors.get(this.ports.target()?.identity ?? "");
  }
  canRetry(): boolean {
    const identity = this.ports.target()?.identity ?? "";
    return this.pending.has(identity) || this.uncompressed.has(identity);
  }
  discardPending(): void {
    const identity = this.ports.target()?.identity;
    if (!identity || this.busy) {
      throw new Error("回溯点仍在保存，请等待完成");
    }
    this.pending.delete(identity);
    this.uncompressed.delete(identity);
    this.errors.delete(identity);
    this.publish();
  }
  contextKey(): string {
    const target = this.ports.target();
    return JSON.stringify([
      target?.identity,
      this.ports.generation(),
      target && this.ports.persistence.current(target.identity)?.snapshot.space.id,
    ]);
  }
  compatible(): boolean {
    const identity = this.ports.target()?.identity;
    const state = identity && this.ports.persistence.checkpointState(identity);
    return !state || state.prefix === null || prefixCompatible(state.prefix, this.ports.messages());
  }
  isRestoring(): boolean {
    return (
      this.restoring?.identity === this.ports.target()?.identity &&
      this.restoring?.generation === this.ports.generation()
    );
  }
  assertCompatible(): void {
    if (this.isRestoring()) {
      throw new Error("正在准备恢复记忆，请等待完成");
    }
    if (!this.compatible()) {
      throw new Error("请选择可用记忆存档：当前记忆依赖的对话前缀已变化");
    }
  }
  freezeTask(spaceId: string): void {
    this.assertCompatible();
    this.taskPrefixes.set(spaceId, {
      generation: this.ports.generation(),
      prefix: capturePrefix(this.ports.messages()),
    });
  }
  finishTask(spaceId: string): void {
    this.taskPrefixes.delete(spaceId);
  }
  captureWrite(spaceId: string, filling = false): { check: () => void; committed: () => void } {
    this.assertCompatible();
    const target = this.ports.target();
    if (!target) {
      throw new Error("当前聊天尚未保存");
    }
    const generation = this.ports.generation();
    const frozen = filling ? this.taskPrefixes.get(spaceId) : undefined;
    if (frozen && frozen.generation !== generation) {
      throw new Error("填表输入所属对话已切换");
    }
    const activePrefix = this.ports.persistence.checkpointState(target.identity)?.prefix;
    const inputPrefix = frozen?.prefix ?? capturePrefix(this.ports.messages());
    const prefix =
      activePrefix && activePrefix.length > inputPrefix.length ? activePrefix : inputPrefix;
    return {
      check: () => {
        if (
          this.ports.generation() !== generation ||
          this.ports.target()?.identity !== target.identity ||
          !prefixCompatible(prefix, this.ports.messages()) ||
          !prefixCompatible(inputPrefix, this.ports.messages())
        ) {
          throw new Error("记忆输入依赖的对话已变化，本批修改已撤销");
        }
        this.assertCompatible();
      },
      committed: () => {
        this.ports.persistence.updatePrefix(target.identity, prefix);
      },
    };
  }
  private capture(): CapturedContext {
    const target = this.ports.target();
    const content = target && this.ports.persistence.current(target.identity);
    const state = target && this.ports.persistence.checkpointState(target.identity);
    if (!target || !content || !state) {
      throw new Error("当前对话没有已提交的记忆空间");
    }
    return {
      target,
      generation: this.ports.generation(),
      snapshot: content.snapshot,
      state,
      messages: this.ports.messages(),
    };
  }
  private assertContext(context: CapturedContext, includeContent = true): void {
    const target = this.ports.target();
    if (
      context.generation !== this.ports.generation() ||
      target?.identity !== context.target.identity ||
      capturePrefix(this.ports.messages()).digest !== capturePrefix(context.messages).digest
    ) {
      throw new Error("对话已变化，请重新预览回溯点");
    }
    if (
      includeContent &&
      (this.ports.persistence.current(target.identity)?.snapshot !== context.snapshot ||
        this.ports.persistence.checkpointState(target.identity) !== context.state)
    ) {
      throw new Error("记忆提交或回溯目录已变化，请重新预览");
    }
  }
  async list(source?: { identity: string; lineageId: string }): Promise<readonly CheckpointView[]> {
    const target = this.ports.target();
    if (!target) {
      return [];
    }
    const generation = this.ports.generation();
    const state = this.ports.persistence.checkpointState(target.identity);
    const local = await this.ports.store.list(source?.identity ?? target.identity);
    if (
      this.ports.generation() !== generation ||
      this.ports.target()?.identity !== target.identity
    ) {
      throw new Error("聊天已切换");
    }
    const entries = new Map<string, { entry: CheckpointEntry; locations: ("chat" | "local")[] }>();
    for (const entry of state?.catalog.entries ?? []) {
      entries.set(entry.id, { entry, locations: ["chat"] });
    }
    for (const point of local) {
      if (
        point.source.kind !== target.kind ||
        (point.source.kind === "character" &&
          target.kind === "character" &&
          point.source.avatarUrl !== target.avatarUrl) ||
        (point.source.kind === "group" &&
          point.chatIdentity.split(":")[1] !== target.identity.split(":")[1])
      ) {
        continue;
      }
      // 来源必须由绑定提供，且角色/群聊身份与谱系均一致，不能按名称搜索别的聊天。
      if (
        source &&
        (point.lineageId !== source.lineageId ||
          point.source.kind !== target.kind ||
          (point.source.kind === "character" &&
            target.kind === "character" &&
            point.source.avatarUrl !== target.avatarUrl) ||
          (point.source.kind === "group" &&
            source.identity.split(":")[1] !== target.identity.split(":")[1]))
      ) {
        continue;
      }
      const existing = entries.get(point.entry.id);
      if (existing && existing.entry.snapshotHash !== point.entry.snapshotHash) {
        throw new Error("文件与本机的同名回溯点内容不一致");
      }
      if (existing) {
        existing.locations.push("local");
      } else {
        entries.set(point.entry.id, { entry: point.entry, locations: ["local"] });
      }
    }
    const messages = this.ports.messages();
    return [...entries.values()]
      .sort((a, b) => b.entry.sequence - a.entry.sequence)
      .map((item) => ({ ...item, compatible: prefixCompatible(item.entry.prefix, messages) }));
  }
  async create(
    label: string | null = null,
    reason: CheckpointEntry["reason"] = "manual",
  ): Promise<void> {
    if (this.busy) {
      throw new Error("回溯点正在保存");
    }
    if (this.canRetry()) {
      throw new Error("已有回溯点尚未完成保存，请先重试");
    }
    this.ports.assertWritable();
    if (reason !== "manual") {
      this.assertCompatible();
    }
    const settings = this.ports.settings();
    if (settings.chatRetention === 0 && settings.localRetention === 0) {
      throw new Error("两处保留份数均为 0，未创建历史");
    }
    const context = this.capture();
    const binding = this.ports.persistence.current(context.target.identity)!.binding;
    if (binding.version === 2 && binding.chatIdentity !== context.target.identity) {
      throw new Error("请先为分支选择相容存档或新建记忆");
    }
    this.busy = true;
    const draft: UncompressedCheckpoint = {
      context,
      id: this.ports.createId(),
      label,
      reason,
      includesRevisionHistory: settings.includeRevisionHistory,
      createdAt: this.ports.now(),
    };
    this.uncompressed.set(context.target.identity, draft);
    try {
      await this.compressPending(draft, true);
    } catch (error) {
      this.errors.set(
        context.target.identity,
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    } finally {
      this.busy = false;
      this.publish();
    }
  }
  async retry(): Promise<void> {
    if (this.busy) {
      throw new Error("回溯点正在保存");
    }
    const identity = this.ports.target()?.identity ?? "";
    const point = this.pending.get(identity);
    const draft = this.uncompressed.get(identity);
    if (!point && !draft) {
      throw new Error("没有待重试回溯点");
    }
    this.busy = true;
    try {
      if (draft) {
        await this.compressPending(draft, false);
      } else {
        await this.savePrepared(point!);
      }
    } catch (error) {
      this.errors.set(identity, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.busy = false;
      this.publish();
    }
  }
  private async compressPending(draft: UncompressedCheckpoint, strict: boolean): Promise<void> {
    const { context } = draft;
    const generation = this.ports.generation();
    const assertOwner = () => {
      if (strict) {
        this.assertContext(context);
      }
      const current = this.ports.persistence.current(context.target.identity);
      if (
        this.ports.generation() !== generation ||
        this.ports.target()?.identity !== context.target.identity ||
        current?.snapshot.space.id !== context.snapshot.space.id ||
        current.snapshot.space.stableId !== context.snapshot.space.stableId
      ) {
        throw new Error("回溯点所属空间已变化，请放弃待重试项后重新保存");
      }
    };
    assertOwner();
    const encoded = await encodeCheckpoint(context.snapshot, draft.includesRevisionHistory);
    assertOwner();
    const local = await this.ports.store.list(context.target.identity);
    assertOwner();
    const state = this.ports.persistence.checkpointState(context.target.identity)!;
    const entry: CheckpointEntry = {
      id: draft.id,
      sequence: local.reduce(
        (next, point) => Math.max(next, point.sequence + 1),
        state.catalog.nextSequence,
      ),
      createdAt: draft.createdAt,
      reason: draft.reason,
      label: draft.label,
      includesRevisionHistory: draft.includesRevisionHistory,
      prefix: context.state.prefix ?? capturePrefix(context.messages),
      snapshotHash: encoded.hash,
      processedFloors: context.snapshot.floorLedger
        .filter((floor) => floor.status === "processed")
        .map((floor) => floor.floor),
    };
    const prepared: PreparedCheckpoint = {
      context,
      entry,
      payload: encoded.payload,
      binary: encoded.binary,
      localDone: this.ports.settings().localRetention === 0,
      chatDone: false,
    };
    this.uncompressed.delete(context.target.identity);
    this.pending.set(context.target.identity, prepared);
    await this.savePrepared(prepared);
  }
  private async savePrepared(point: PreparedCheckpoint): Promise<void> {
    const { context, entry } = point;
    const generation = this.ports.generation();
    const assertOwner = () => {
      const current = this.ports.persistence.current(context.target.identity);
      if (
        this.ports.target()?.identity !== context.target.identity ||
        this.ports.generation() !== generation ||
        current?.snapshot.space.id !== context.snapshot.space.id ||
        current.snapshot.space.stableId !== context.snapshot.space.stableId
      ) {
        throw new Error("回溯点所属空间已变化，旧保存操作已停止");
      }
    };
    // 重试只要求相同活动选择，当前 data 取保存协调器最新受管提交。
    assertOwner();
    const failures: string[] = [];
    const localRetention = this.ports.settings().localRetention;
    if (localRetention === 0) {
      point.localDone = true;
    }
    if (!point.localDone) {
      try {
        await this.ports.store.put(
          {
            key: JSON.stringify([context.target.identity, entry.id]),
            chatIdentity: context.target.identity,
            source: context.target,
            lineageId: context.state.catalog.lineageId,
            sequence: entry.sequence,
            entry,
            schemaVersion: point.payload.schemaVersion,
            binary: point.binary,
          },
          localRetention,
        );
        if (this.ports.settings().localRetention !== localRetention) {
          await this.ports.store.prune(this.ports.settings().localRetention);
        }
        point.localDone = true;
      } catch (error) {
        failures.push(`本机历史：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!point.chatDone) {
      try {
        assertOwner();
        const latest = this.ports.persistence.checkpointState(context.target.identity)!;
        const catalog = latest.catalog;
        const updated = retainCheckpoints(
          {
            ...catalog,
            revision: catalog.revision + 1,
            nextSequence: Math.max(catalog.nextSequence, entry.sequence + 1),
            entries: [...catalog.entries.filter((item) => item.id !== entry.id), entry],
            snapshots: { ...catalog.snapshots, [entry.snapshotHash]: point.payload },
            automaticBaseline:
              entry.reason === "manual" ? catalog.automaticBaseline : entry.processedFloors,
          },
          this.ports.settings().chatRetention,
        );
        this.ports.persistence.updateCheckpoints(context.target.identity, {
          ...latest,
          prefix: latest.prefix ?? entry.prefix,
          catalog: updated,
        });
        await this.ports.persistence.saveCheckpointCatalog(context.target.identity);
        point.chatDone = true;
      } catch (error) {
        failures.push(`聊天文件历史：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (point.localDone && point.chatDone) {
      this.pending.delete(context.target.identity);
      this.errors.delete(context.target.identity);
    }
    if (failures.length) {
      const message = failures.join("；");
      this.errors.set(context.target.identity, message);
      throw new Error(message);
    }
  }
  async taskSucceeded(spaceId: string, initialization: boolean): Promise<void> {
    const target = this.ports.target();
    const content = target && this.ports.persistence.current(target.identity);
    if (!target || content?.snapshot.space.id !== spaceId) {
      return;
    }
    const settings = this.ports.settings();
    if (!settings.automatic || (settings.chatRetention === 0 && settings.localRetention === 0)) {
      return;
    }
    const state = this.ports.persistence.checkpointState(target.identity)!;
    const baseline = new Set(state.catalog.automaticBaseline);
    const added = content.snapshot.floorLedger.filter(
      (row) => row.status === "processed" && !baseline.has(row.floor),
    );
    if (initialization || added.length >= settings.floorInterval) {
      try {
        await this.create(null, initialization ? "initialization" : "fill");
      } catch (error) {
        this.errors.set(
          target.identity,
          `自动回溯点未完成：${error instanceof Error ? error.message : String(error)}`,
        );
        this.publish();
        throw error;
      }
    }
  }
  async preview(
    id: string,
    source?: { identity: string; lineageId: string },
  ): Promise<CheckpointPreview> {
    const context = this.capture();
    const views = await this.list(source);
    this.assertContext(context);
    const view = views.find((point) => point.entry.id === id);
    if (!view) {
      throw new Error("回溯点已删除或淘汰");
    }
    if (!view.compatible) {
      throw new Error("此回溯点依赖的消息前缀不适用于当前对话");
    }
    const snapshot = await decodeCheckpoint(
      await this.readPayload(view.entry, source?.identity ?? context.target.identity),
      view.entry.snapshotHash,
    );
    this.assertContext(context);
    if (!view.entry.includesRevisionHistory && snapshot.history.length !== 0) {
      throw new Error("回溯点修订历史标记与实际内容不一致");
    }
    const token = {};
    this.previews.set(token, { context, source, entry: view.entry });
    return { id, entry: view.entry, snapshot, token };
  }
  async restore(preview: CheckpointPreview, branch = false): Promise<void> {
    if (this.isRestoring()) {
      throw new Error("恢复正在准备中");
    }
    const saved = this.previews.get(preview.token);
    if (!saved) {
      throw new Error("恢复确认已过期，请重新预览");
    }
    const { context } = saved;
    this.assertContext(context);
    const operation = { identity: context.target.identity, generation: context.generation };
    this.restoring = operation;
    try {
      const fresh = await this.preview(saved.entry.id, saved.source);
      this.assertContext(context);
      if (JSON.stringify(fresh.entry) !== JSON.stringify(saved.entry)) {
        throw new Error("回溯点内容已变化，请重新预览");
      }
      this.previews.delete(preview.token);
      await this.ports.restore(fresh.snapshot, fresh.entry.prefix, fresh.id, branch);
    } finally {
      if (this.restoring === operation) {
        this.restoring = undefined;
      }
      this.publish();
    }
  }
  private async readPayload(entry: CheckpointEntry, identity: string): Promise<CheckpointPayload> {
    const state = this.ports.persistence.checkpointState(this.ports.target()!.identity)!;
    const payload = state.catalog.snapshots[entry.snapshotHash];
    if (payload) {
      return payload;
    }
    const point = (await this.ports.store.list(identity)).find(
      (item) => item.entry.id === entry.id && item.entry.snapshotHash === entry.snapshotHash,
    );
    if (!point) {
      throw new Error("回溯点载荷已被淘汰");
    }
    return localCheckpointPayload(point);
  }
  async export(id: string): Promise<MemorySpaceBackup> {
    const context = this.capture();
    const entry = (await this.list()).find((point) => point.entry.id === id)?.entry;
    if (!entry) {
      throw new Error("回溯点不存在");
    }
    const snapshot = await decodeCheckpoint(
      await this.readPayload(entry, context.target.identity),
      entry.snapshotHash,
    );
    this.assertContext(context);
    return snapshot;
  }
  async exportRaw(id: string): Promise<{
    format: "ste-memory-checkpoint";
    version: 1;
    entry: CheckpointEntry;
    payload: CheckpointPayload;
  }> {
    const context = this.capture();
    const entry = (await this.list()).find((point) => point.entry.id === id)?.entry;
    if (!entry) {
      throw new Error("回溯点不存在");
    }
    const payload = await this.readPayload(entry, context.target.identity);
    this.assertContext(context);
    return { format: "ste-memory-checkpoint", version: 1, entry, payload };
  }
  async rename(id: string, label: string | null): Promise<void> {
    await this.edit(id, label);
  }
  async remove(id: string): Promise<void> {
    await this.edit(id);
  }
  private async edit(id: string, label?: string | null): Promise<void> {
    const context = this.capture();
    this.ports.assertWritable();
    const catalog = context.state.catalog;
    const entries =
      label === undefined
        ? catalog.entries.filter((entry) => entry.id !== id)
        : catalog.entries.map((entry) => (entry.id === id ? { ...entry, label } : entry));
    if (label === undefined) {
      await this.ports.store.remove(context.target.identity, id);
    } else {
      await this.ports.store.rename(context.target.identity, id, label);
    }
    this.assertContext(context);
    const next = retainCheckpoints(
      { ...catalog, entries, revision: catalog.revision + 1 },
      this.ports.settings().chatRetention,
    );
    this.ports.persistence.updateCheckpoints(context.target.identity, {
      ...context.state,
      catalog: next,
    });
    try {
      await this.ports.persistence.saveCheckpointCatalog(context.target.identity);
    } finally {
      this.publish();
    }
  }
  async applyRetention(): Promise<void> {
    const settings = this.ports.settings();
    await this.ports.store.prune(settings.localRetention);
    const target = this.ports.target();
    const state = target && this.ports.persistence.checkpointState(target.identity);
    if (target && state) {
      this.ports.persistence.updateCheckpoints(target.identity, {
        ...state,
        catalog: retainCheckpoints(state.catalog, settings.chatRetention),
      });
    }
    this.publish();
  }
}
