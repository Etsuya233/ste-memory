import type { BackupIdFactory, MemorySpaceBackup } from "../backup/index.ts";
import type { MemorySpace, MemorySpaceId } from "../memory/index.ts";
import {
  emptyCheckpointState,
  retainCheckpoints,
  type ChatPrefix,
} from "../checkpoints/checkpoint-model.ts";
import {
  capturePrefix,
  prefixCompatible,
  type PrefixMessage,
} from "../checkpoints/checkpoint-codec.ts";
import { cloneMemorySnapshot } from "../memory-snapshot/snapshot-clone.ts";
import type {
  ChatFileTarget,
  ChatSnapshotPersistence,
} from "../chat-mirror/chat-snapshot-persistence.ts";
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
  SpaceContextStatus,
} from "./chat-space-context.ts";
export * from "./chat-space-context.ts";

export interface ChatSpaceManagerPorts {
  readonly messages?: () => readonly PrefixMessage[];
  readonly compatible?: () => boolean;
  readonly beginReplacement?: (id: MemorySpaceId) => () => void;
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
  readonly unloadSnapshot: (id: MemorySpaceId, target: ChatFileTarget) => Promise<void>;
  readonly stopSpaceWrites: (id: MemorySpaceId) => Promise<void>;
  readonly captureRetirement: (id: MemorySpaceId, target: ChatFileTarget) => () => Promise<void>;
  readonly findSpace: (id: MemorySpaceId) => Promise<MemorySpace | undefined>;
  readonly createIds: BackupIdFactory;
  readonly now: () => string;
}

interface ChatSelection {
  readonly chat: ChatSnapshot;
  readonly target: ChatFileTarget;
}
export interface CurrentBranchPreview {
  readonly prefix: ChatPrefix;
  readonly apply: () => Promise<SpaceContextStatus>;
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
  #candidate: CandidateRequest | undefined;
  readonly #listeners = new Set<() => void>();
  private readonly ports: ChatSpaceManagerPorts;

  constructor(ports: ChatSpaceManagerPorts) {
    this.ports = ports;
  }

  getStatus(): SpaceContextStatus | undefined {
    return this.#status;
  }

  checkCompatibility(): SpaceContextStatus | undefined {
    if (
      this.#status?.kind === "branch-detected" &&
      this.#status.calibration &&
      this.ports.compatible?.()
    ) {
      const status = this.#status;
      return this.publish({
        kind: "active",
        binding: status.binding,
        space: status.space,
        created: false,
        restored: true,
      });
    }
    if (this.#status?.kind === "active" && this.ports.compatible && !this.ports.compatible()) {
      const status = this.#status;
      const content =
        this.#selection && this.ports.persistence.current(this.#selection.target.identity);
      if (content) {
        return this.publish({
          kind: "branch-detected",
          calibration: true,
          binding: status.binding,
          space: status.space,
          originalChatIdentity: this.#selection!.target.identity,
          source: content.snapshot,
        });
      }
    }
    return this.#status;
  }

  onStatusChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  clearCurrent(): void {
    this.#selection = undefined;
    this.#status = undefined;
    for (const listener of this.#listeners) {
      listener();
    }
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
    const unit = await this.ports.persistence.load(target, binding.spaceId);
    if (this.#selection !== selection) {
      return { kind: "load-error", humanMsg: "聊天已切换" };
    }
    if (!unit) {
      throw new Error("当前聊天文件没有记忆快照，无法加载已绑定空间");
    }
    // 沿用角色聊天的移植兼容约定：角色索引改变但文件名相同时允许升级绑定。
    // 文件名不能保证跨角色唯一；同 ID 被其他文件接管时，由空间生命周期检查 owner。
    const sameImportedFile =
      target.kind === "character" &&
      binding.version === 2 &&
      binding.chatIdentity.replace(/^char:[^:]+:/, "") === target.chatId;
    if (binding.version === 2 && binding.chatIdentity !== target.identity && !sameImportedFile) {
      this.ports.persistence.remember(target, unit, binding);
      return this.publish({
        kind: "branch-detected",
        binding,
        space: unit.space,
        originalChatIdentity: binding.chatIdentity,
        source: unit,
      });
    }
    if (binding.version === 1 || binding.chatIdentity !== target.identity) {
      return this.saveCandidate(selection, () => unit, "replacement");
    }
    this.ports.persistence.remember(target, unit, binding);
    const state = this.ports.persistence.checkpointState(target.identity);
    if (
      state?.prefix &&
      this.ports.messages &&
      !prefixCompatible(state.prefix, this.ports.messages())
    ) {
      await this.ports.activateSnapshot(target, binding, unit);
      return this.publish({
        kind: "branch-detected",
        calibration: true,
        binding,
        space: unit.space,
        originalChatIdentity: target.identity,
        source: unit,
      });
    }
    if (state?.prefix === null && this.ports.messages) {
      this.ports.persistence.updateCheckpoints(target.identity, {
        ...state,
        prefix: capturePrefix(this.ports.messages()),
        catalog: {
          ...state.catalog,
          automaticBaseline: unit.floorLedger
            .filter((row) => row.status === "processed")
            .map((row) => row.floor),
        },
      });
    }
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
    if (option.action === "clone" && this.ports.messages) {
      const preview = this.previewCurrentBranch();
      if (!preview) {
        throw new Error("请先选择与当前消息前缀相容的回溯点");
      }
      return preview.apply();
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

  previewCurrentBranch(): CurrentBranchPreview | undefined {
    const status = this.#status;
    if (status?.kind !== "branch-detected" || status.calibration || !this.ports.messages) {
      return undefined;
    }
    const selection = this.requireSelection();
    const state = this.ports.persistence.checkpointState(selection.target.identity);
    const content = this.ports.persistence.current(selection.target.identity);
    const prefix = state?.prefix;
    if (!prefix || !prefixCompatible(prefix, this.ports.messages())) {
      return undefined;
    }
    const messages = capturePrefix(this.ports.messages());
    return {
      prefix,
      apply: () => {
        if (
          this.#selection !== selection ||
          this.#status !== status ||
          this.ports.persistence.checkpointState(selection.target.identity) !== state ||
          this.ports.persistence.current(selection.target.identity) !== content ||
          capturePrefix(this.ports.messages!()).digest !== messages.digest
        ) {
          throw new Error("当前记忆或聊天已变化，请重新预览");
        }
        return this.restoreCheckpoint(status.source, prefix, null, true);
      },
    };
  }

  async importSpace(unit: MemorySpaceBackup): Promise<SpaceContextStatus> {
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
    );
  }

  async restoreCheckpoint(
    unit: MemorySpaceBackup,
    prefix: ChatPrefix,
    pointId: string | null,
    branch: boolean,
  ): Promise<SpaceContextStatus> {
    const selection = this.requireSelection();
    const before = this.ports.persistence.current(selection.target.identity);
    const state = this.ports.persistence.checkpointState(selection.target.identity);
    const messages = this.ports.messages && capturePrefix(this.ports.messages());
    if (!state || !this.ports.messages || !prefixCompatible(prefix, this.ports.messages())) {
      throw new Error("回溯点已不适用于当前对话");
    }
    const check = () => {
      if (
        this.ports.persistence.current(selection.target.identity) !== before ||
        this.ports.persistence.checkpointState(selection.target.identity) !== state ||
        capturePrefix(this.ports.messages!()).digest !== messages!.digest ||
        !prefixCompatible(prefix, this.ports.messages!())
      ) {
        throw new Error("准备期间记忆或对话已变化，请重新预览回溯点");
      }
    };
    return this.saveCandidate(
      selection,
      () => {
        check();
        return cloneMemorySnapshot(
          unit,
          this.ports.createIds,
          buildChatSpaceName(selection.chat),
          this.ports.now(),
        );
      },
      "replacement",
      { prefix, pointId, branch, check },
    );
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
    if (this.#selection !== request.selection || this.#candidate !== request) {
      throw new Error("候选操作已过期，请在当前聊天重新确认");
    }
  }

  private async saveCandidate(
    selection: ChatSelection,
    build: () => MemorySpaceBackup | Promise<MemorySpaceBackup>,
    origin: "created" | "replacement",
    restore?: { prefix: ChatPrefix; pointId: string | null; branch: boolean; check: () => void },
  ): Promise<SpaceContextStatus> {
    if (this.ports.persistence.hasPendingReplacement(selection.target.identity)) {
      throw new Error("候选空间尚待核验，请先强制同步");
    }
    const request: CandidateRequest = {
      selection,
      oldId:
        this.#status?.kind === "active" ||
        (this.#status?.kind === "branch-detected" && this.#status.calibration)
          ? this.#status.space.id
          : undefined,
    };
    this.#candidate = request;
    const release = request.oldId && this.ports.beginReplacement?.(request.oldId);
    try {
      this.assertCandidateCurrent(request);
      const unit = await build();
      this.assertCandidateCurrent(request);
      await this.ports.validateSnapshot(unit);
      this.assertCandidateCurrent(request);
      if (request.oldId) {
        await this.ports.stopSpaceWrites(request.oldId);
        this.assertCandidateCurrent(request);
      }
      restore?.check();
      if (request.oldId && request.oldId !== unit.space.id) {
        request.retireOld = this.ports.captureRetirement(request.oldId, selection.target);
      }
      const binding: ChatSpaceBindingV2 = {
        version: 2,
        spaceId: unit.space.id,
        chatIdentity: selection.target.identity,
      };
      const state =
        this.ports.persistence.checkpointState(selection.target.identity) ??
        emptyCheckpointState(unit.space.stableId);
      if (this.ports.messages) {
        const filtered = restore?.branch
          ? state.catalog.entries.filter((entry) =>
              prefixCompatible(entry.prefix, this.ports.messages!()),
            )
          : state.catalog.entries;
        const catalog = retainCheckpoints({ ...state.catalog, entries: filtered }, filtered.length);
        this.ports.persistence.updateCheckpoints(selection.target.identity, {
          ...state,
          prefix: restore?.prefix ?? capturePrefix(this.ports.messages()),
          restoredFrom: restore?.pointId ?? null,
          catalog: {
            ...catalog,
            revision: catalog.revision + 1,
            automaticBaseline: unit.floorLedger
              .filter((row) => row.status === "processed")
              .map((row) => row.floor),
          },
        });
      }
      await this.activate(selection, binding, unit, origin);
      this.assertCandidateCurrent(request);
      await this.ports.persistence.replace(selection.target, unit, binding, request.retireOld);
      return {
        kind: "active",
        binding,
        space: unit.space,
        created: origin === "created",
        restored: false,
      };
    } finally {
      if (release) {
        release();
      }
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
    return this.publish({
      kind: "active",
      binding,
      space: unit.space,
      created: origin === "created",
      restored: origin === "restored",
    });
  }

  private publish(status: SpaceContextStatus): SpaceContextStatus {
    this.#status = status;
    for (const listener of this.#listeners) {
      listener();
    }
    return status;
  }
}
