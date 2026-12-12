import type { BackupIdFactory, MemorySpaceBackup } from "../backup/index.ts";
import type { ImportPhase } from "../backup/import-diagnostic.ts";
import type { MemorySpace, MemorySpaceId } from "../memory/index.ts";
import { cloneMemorySnapshot } from "../memory-snapshot/snapshot-clone.ts";
import {
  ChatSnapshotBindingConflict,
  type ChatFileTarget,
  type ChatSnapshotPersistence,
} from "../chat-mirror/chat-snapshot-persistence.ts";
import type { ChatMirrorFile } from "../chat-mirror/chat-mirror-file.ts";
import {
  buildChatSpaceName,
  chatIdentityKey,
  UNSAVED_CHAT_MESSAGE,
  BINDING_UNRECOGNIZED_MESSAGE,
} from "./chat-space-context.ts";
import type {
  ChatSnapshot,
  ChatBindingStore,
  ChatSpaceBinding,
  ChatSpaceBindingV2,
  FileSnapshotRecoveryPreview,
  SpaceContextStatus,
} from "./chat-space-context.ts";
export * from "./chat-space-context.ts";

export interface ChatSpaceManagerPorts {
  readonly getChat: () => ChatSnapshot;
  readonly captureTarget: () => ChatFileTarget | undefined;
  readonly bindingStore: Pick<ChatBindingStore, "read">;
  readonly persistence: ChatSnapshotPersistence;
  readonly createSnapshot: (name: string) => Promise<MemorySpaceBackup>;
  readonly validateSnapshot: (unit: MemorySpaceBackup) => Promise<void>;
  readonly activateSnapshot: (
    target: ChatFileTarget,
    binding: ChatSpaceBinding,
    unit: MemorySpaceBackup,
  ) => Promise<void>;
  readonly onReplacement?: (target: ChatFileTarget, unit: MemorySpaceBackup) => Promise<void>;
  readonly unloadSnapshot: (id: MemorySpaceId, target: ChatFileTarget) => Promise<void>;
  readonly prepareReplacement: (
    target: ChatFileTarget,
    oldId: MemorySpaceId | undefined,
  ) => Promise<() => void>;
  readonly readOnly?: () => boolean;
  readonly assertCanReplace: (target: ChatFileTarget) => void;
  readonly reportError: (error: unknown) => void;
  readonly captureRetirement: (id: MemorySpaceId, target: ChatFileTarget) => () => Promise<void>;
  readonly findSpace: (id: MemorySpaceId) => Promise<MemorySpace | undefined>;
  readonly createIds: BackupIdFactory;
  readonly now: () => string;
}

interface ChatSelection {
  readonly chat: ChatSnapshot;
  readonly target: ChatFileTarget;
}

type ActivationOrigin = "created" | "restored" | "replacement";
interface CandidateRequest {
  readonly selection: ChatSelection;
  readonly oldId: MemorySpaceId | undefined;
  retireOld?: () => Promise<void>;
}

/** 当前聊天只激活一个空间；候选与待保存状态由 persistence 持有。 */
export class ChatSpaceManager {
  #status: SpaceContextStatus | undefined;
  #selection: ChatSelection | undefined;
  #activeSelection: ChatSelection | undefined;
  #candidate: CandidateRequest | undefined;
  #recovery: { file: ChatMirrorFile; binding: ChatSpaceBinding } | undefined;
  readonly #listeners = new Set<() => void>();
  private readonly ports: ChatSpaceManagerPorts;

  constructor(ports: ChatSpaceManagerPorts) {
    this.ports = ports;
  }

  getStatus(): SpaceContextStatus | undefined {
    return this.#status;
  }

  getActiveStatus(chatKey: string): Extract<SpaceContextStatus, { kind: "active" }> | undefined {
    if (
      this.#activeSelection === this.#selection &&
      this.#selection?.target.identity === chatKey &&
      this.#status?.kind === "active"
    ) {
      return this.#status;
    }
  }

  onStatusChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  clearCurrent(): void {
    this.#selection = undefined;
    this.#activeSelection = undefined;
    this.#status = undefined;
    this.#recovery = undefined;
    this.notify();
  }

  reportLoadError(error: unknown): void {
    this.publish({
      kind: "load-error",
      humanMsg: error instanceof Error ? error.message : String(error),
    });
  }

  async refreshSpace(id: MemorySpaceId): Promise<void> {
    const status = this.#status;
    if (status?.kind !== "active" || status.space.id !== id) {
      return;
    }
    const space = await this.ports.findSpace(id);
    if (!space) {
      throw new Error("当前空间尚未加载");
    }
    if (this.#status === status) {
      this.publish({ ...status, space });
    }
  }

  async syncToCurrentChat(): Promise<SpaceContextStatus> {
    const chat = this.ports.getChat();
    const target = this.ports.captureTarget();
    if (!target) {
      return this.publish({ kind: "unsaved-chat", humanMsg: UNSAVED_CHAT_MESSAGE });
    }
    // 每次进入聊天都建立新的选择对象；A→B→A 不能让第一次 A 的异步结果重新生效。
    const selection = { chat, target };
    this.#selection = selection;
    this.#recovery = undefined;
    const read = this.ports.bindingStore.read();
    if (read.kind === "unrecognized") {
      return this.publish({ kind: "binding-unrecognized", humanMsg: BINDING_UNRECOGNIZED_MESSAGE });
    }
    const pending = this.ports.persistence.current(target.identity);
    if (pending && this.ports.persistence.hasPendingReplacement(target.identity)) {
      // 返回本页中的待确认聊天时恢复唯一候选，继续保持其编辑门控。
      this.ports.persistence.remember(target, pending.snapshot, pending.binding);
      this.ports.persistence.restoreCandidate(target.identity);
      return this.activate(selection, pending.binding, pending.snapshot, "replacement");
    }
    if (read.kind === "none") {
      return this.initializeChat(selection);
    }
    return this.loadBoundChat(selection, pending?.binding ?? read.binding);
  }

  private async initializeChat(selection: ChatSelection): Promise<SpaceContextStatus> {
    const { target, chat } = selection;
    if (this.ports.persistence.hasPendingReplacement(target.identity)) {
      throw new Error("新空间尚未保存，请重试保存候选空间");
    }
    const orphan = await this.ports.persistence.load(target);
    if (this.#selection !== selection) {
      throw new Error("聊天已切换，初始化操作已过期");
    }
    if (orphan) {
      throw new Error("聊天文件已有记忆快照但缺少空间绑定，已停止初始化");
    }
    return this.saveCandidate(
      selection,
      () => this.ports.createSnapshot(buildChatSpaceName(chat)),
      "created",
    );
  }

  private async loadBoundChat(
    selection: ChatSelection,
    binding: ChatSpaceBinding,
  ): Promise<SpaceContextStatus> {
    const { target } = selection;
    const loaded = await this.ports.persistence.load(target, binding).catch((error: unknown) => {
      if (error instanceof ChatSnapshotBindingConflict) {
        return error;
      }
      throw error;
    });
    if (this.#selection !== selection) {
      return { kind: "load-error", humanMsg: "聊天已切换" };
    }
    if (loaded instanceof ChatSnapshotBindingConflict) {
      const file = loaded.file;
      this.#recovery = structuredClone({ file, binding });
      return this.publish({
        kind: "snapshot-conflict",
        humanMsg: loaded.message,
        name: file.data.space.name,
        updatedAt: file.updatedAt,
        tableCount: file.data.tables.length,
        recordCount: file.data.records.length,
        hasFloorProgress: file.data.floorLedger.length > 0,
      });
    }
    if (!loaded) {
      throw new Error("当前聊天文件没有记忆快照，无法加载已绑定空间");
    }
    const unit = loaded.snapshot;
    // 沿用角色聊天的移植兼容约定：角色索引改变但文件名相同时允许升级绑定。
    // 文件名不能保证跨角色唯一；同 ID 被其他文件接管时，由空间生命周期检查 owner。
    const sameImportedFile =
      target.kind === "character" &&
      binding.version === 2 &&
      binding.chatIdentity.replace(/^char:[^:]+:/, "") === target.chatId;
    if (binding.version === 2 && binding.chatIdentity !== target.identity && !sameImportedFile) {
      return this.publish({
        kind: "branch-detected",
        binding,
        space: unit.space,
        originalChatIdentity: binding.chatIdentity,
        source: unit,
      });
    }
    // 只读时仍可浏览和导出旧文件。升级和旧台账清理推迟到 Storage 可用后。
    if (
      !this.ports.readOnly?.() &&
      (loaded.replacement || binding.version === 1 || binding.chatIdentity !== target.identity)
    ) {
      return this.saveCandidate(
        selection,
        () => unit,
        "replacement",
        loaded.replacement?.confirmed,
      );
    }
    this.ports.persistence.remember(target, unit, binding);
    return this.activate(selection, binding, unit, "restored");
  }

  async resolveBranch(
    option:
      | { readonly action: "create" }
      | { readonly action: "clone"; readonly sourceSpaceId: MemorySpaceId },
  ): Promise<SpaceContextStatus> {
    const status = this.#status;
    const selection = this.requireSelection();
    if (status?.kind !== "branch-detected") {
      throw new Error("当前聊天没有待处理的分支");
    }
    return this.saveCandidate(
      selection,
      () =>
        option.action === "create"
          ? this.ports.createSnapshot(buildChatSpaceName(selection.chat))
          : cloneMemorySnapshot(
              status.source,
              this.ports.createIds,
              buildChatSpaceName(selection.chat),
              this.ports.now(),
            ),
      "created",
    );
  }

  async importSpace(
    unit: MemorySpaceBackup,
    stage?: (phase: ImportPhase) => void,
    hooks?: {
      beforeActivate: () => Promise<void>;
      confirmed: () => Promise<void>;
    },
  ): Promise<SpaceContextStatus> {
    const selection = this.requireSelection();
    return this.saveCandidate(
      selection,
      () =>
        cloneMemorySnapshot(
          unit,
          this.ports.createIds,
          buildChatSpaceName(selection.chat),
          this.ports.now(),
        ),
      "replacement",
      hooks?.confirmed,
      stage,
      hooks?.beforeActivate,
    );
  }

  async recoverFileSnapshot(preview: FileSnapshotRecoveryPreview): Promise<void> {
    const recovery = this.#recovery;
    if (!recovery || this.#status !== preview) {
      throw new Error("恢复预览已过期，请重新加载当前对话");
    }
    const { target } = this.requireSelection();
    await this.importSpace(recovery.file.data, undefined, {
      beforeActivate: async () => {
        await this.ports.persistence.assertRecoveryFileUnchanged(target, recovery.file);
        const current = this.ports.bindingStore.read();
        const binding = recovery.binding;
        if (
          current.kind !== "bound" ||
          current.binding.spaceId !== binding.spaceId ||
          current.binding.version !== binding.version ||
          (binding.version === 2 &&
            (current.binding.version !== 2 ||
              current.binding.chatIdentity !== binding.chatIdentity))
        ) {
          throw new Error("聊天文件中的记忆空间绑定已变化，请重新加载后再恢复");
        }
      },
      confirmed: async () => {
        const status = this.getActiveStatus(target.identity);
        if (status) {
          this.publish({ ...status, recoveredFromFile: true });
        }
      },
    });
  }

  private requireSelection(): ChatSelection {
    const selection = this.#selection;
    if (!selection || chatIdentityKey(this.ports.getChat()) !== selection.target.identity) {
      throw new Error("聊天已切换，请回到原聊天后操作");
    }
    return selection;
  }

  private assertCandidateCurrent(request: CandidateRequest): void {
    // 请求身份同时约束聊天选择与本次候选，较早的导入/克隆不能覆盖后来的操作。
    if (
      this.#selection !== request.selection ||
      this.#candidate !== request ||
      chatIdentityKey(this.ports.getChat()) !== request.selection.target.identity
    ) {
      throw new Error("候选操作已过期，请在当前聊天重新确认");
    }
  }

  private async saveCandidate(
    selection: ChatSelection,
    build: () => MemorySpaceBackup | Promise<MemorySpaceBackup>,
    origin: "created" | "replacement",
    confirmed?: () => Promise<void>,
    stage?: (phase: ImportPhase) => void,
    beforeActivate?: () => Promise<void>,
  ): Promise<SpaceContextStatus> {
    this.ports.assertCanReplace(selection.target);
    const request: CandidateRequest = {
      selection,
      oldId: this.#status?.kind === "active" ? this.#status.space.id : undefined,
    };
    this.#candidate = request;
    this.assertCandidateCurrent(request);
    stage?.("clone");
    const unit = await build();
    this.assertCandidateCurrent(request);
    stage?.("database-validation");
    await this.ports.validateSnapshot(unit);
    this.assertCandidateCurrent(request);
    stage?.("stop-writes");
    const release = await this.ports.prepareReplacement(selection.target, request.oldId);
    try {
      this.assertCandidateCurrent(request);
      if (beforeActivate) {
        await beforeActivate();
        this.assertCandidateCurrent(request);
      }
      if (request.oldId && request.oldId !== unit.space.id) {
        request.retireOld = this.ports.captureRetirement(request.oldId, selection.target);
      }
      const binding: ChatSpaceBindingV2 = {
        version: 2,
        spaceId: unit.space.id,
        chatIdentity: selection.target.identity,
      };
      stage?.("activate");
      await this.activate(selection, binding, unit, origin);
      this.assertCandidateCurrent(request);
      const onReplacement = origin === "replacement" ? this.ports.onReplacement : undefined;
      stage?.("save-confirm-retire");
      await this.ports.persistence.replace(
        selection.target,
        unit,
        binding,
        onReplacement
          ? async () => {
              await onReplacement(selection.target, unit);
              await confirmed?.();
            }
          : confirmed,
        request.retireOld,
      );
      return {
        kind: "active",
        binding,
        space: unit.space,
        created: origin === "created",
        restored: false,
      };
    } finally {
      release();
    }
  }

  private async activate(
    selection: ChatSelection,
    binding: ChatSpaceBinding,
    unit: MemorySpaceBackup,
    origin: ActivationOrigin,
  ): Promise<SpaceContextStatus> {
    if (this.#selection !== selection) {
      return { kind: "load-error", humanMsg: "聊天已切换" };
    }
    await this.ports.activateSnapshot(selection.target, binding, unit);
    if (this.#selection !== selection) {
      await this.ports.unloadSnapshot(unit.space.id, selection.target);
      return { kind: "load-error", humanMsg: "聊天已切换" };
    }
    this.#activeSelection = selection;
    return this.publish({
      kind: "active",
      binding,
      space: unit.space,
      created: origin === "created",
      restored: origin === "restored",
    });
  }

  private publish(status: SpaceContextStatus): SpaceContextStatus {
    if (status.kind !== "snapshot-conflict") {
      this.#recovery = undefined;
    }
    this.#status = status;
    this.notify();
    return status;
  }

  private notify(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        this.ports.reportError(error);
      }
    }
  }
}
