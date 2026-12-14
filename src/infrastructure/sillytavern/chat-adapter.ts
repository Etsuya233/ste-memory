import {
  migrateAutoFillSettings,
  type AutoFillChatStore,
  type AutoFillChatState,
} from "../../features/fill-tasks/auto-fill-settings.ts";
import type {
  ChatBindingStore,
  ChatBindingStoreRead,
  ChatSnapshot,
  ChatSpaceBinding,
} from "../../features/chat-binding/chat-space-manager.ts";

import type {
  MemoryMacroRegistrationPort,
  MemoryMacroExecutionContext,
  MemoryMacroArgSpec,
} from "../../features/macros/memory-macro-service.ts";
import type {
  AgentPromptNames,
  AgentPromptSnapshot,
} from "../../features/agent-presets/preset-composer.ts";
import {
  formatAgentPresetSelection,
  readAgentPresetSelection,
  type AgentPresetSelectionStore,
} from "../../features/agent-presets/preset-model.ts";
import type { ChatFileTarget, ChatSnapshotFileStore } from "../../features/chat-mirror/index.ts";
import { chatIdentityKey } from "../../features/chat-binding/chat-space-manager.ts";
import type { MemoryStorage } from "./memory-storage.ts";
import { StChatSnapshotFileStore } from "./chat-snapshot-file-store.ts";
import {
  formatCleaningRuleSelection,
  readCleaningRuleSelection,
  type CleaningRuleStore,
} from "../../features/cleaning/cleaning-rules.ts";
import { resolveFloorJump } from "./floor-jump.ts";
import type { MemoryChatMessage } from "../../features/public-read/chat-api.ts";
import {
  mergeChatScopeMacros,
  type ChatScopeMacroStore,
} from "../../features/macros/chat-scope-macros.ts";
import type { MemoryView } from "../../features/macros/memory-views.ts";
import type { GenerationIdentity } from "../../features/generation/generation-identity.ts";
/**
 * ST 1.18 getContext() 返回对象的插件所需子集（public/scripts/st-context.js 已核实）。
 * 事件 payload 事实（public/script.js 已核实）：CHAT_CHANGED 带当前 chatId、
 * MESSAGE_SENT 带消息下标、MESSAGE_RECEIVED 带（下标, 类型）；发送事件把下标
 * 与监听器 Promise 交给自动召回，其余数据按需重读当前快照。
 */
export interface StContext {
  /** ST 公开命令注册表；/hide 回调同步更新消息后保存聊天。 */
  SlashCommandParser?: {
    readonly commands: {
      readonly hide?: {
        readonly callback: (args: Record<string, never>, value: string) => Promise<unknown>;
      };
    };
  };
  /** 当前对话文件名（无 .jsonl）；临时/未保存对话为 undefined */
  stopGeneration?: () => boolean;
  chatId?: string;
  /** 当前角色索引；群聊为 undefined */
  characterId?: number | string | undefined;
  /** 当前群聊 id（selected_group）；非群聊为 null */
  groupId?: string | number | null;
  /** 角色名（name2）；群聊为 undefined */
  name2?: string;
  /** 当前用户显示名（name1；Agent 预设 {{user}} 占位符展开用） */
  name1?: string;
  /** 群聊列表（{{char}} 群聊展开为群名时经 id 查找群名；{{char_card}} 经 members 取群成员卡） */
  groups?: readonly {
    id: string | number;
    name?: string;
    /** 群成员 = 角色卡 avatar 文件名数组（旧格式可能存名字），非下标/非 id */
    members?: readonly string[];
  }[];
  /** 当前对话消息数组（同步楼层 = 数组下标，ADR 0003） */
  chat?: readonly unknown[];
  /**
   * ST 当前用户 Persona 描述（power_user.persona_description，personas.js 已核实：
   * 随当前 persona 切换/编辑同步更新）——{{user_card}} 占位符展开用。
   */
  powerUserSettings?: { readonly persona_description?: string };
  /**
   * 当前角色卡数组（st-context.js 暴露 characters：角色卡 description 读取源，
   * {{char_card}} 占位符展开用；characterId 即 this_chid 数组下标，角色卡对象
   * 无 id 字段——下标即 id）。
   */
  characters?: readonly {
    readonly avatar?: string;
    readonly name?: string;
    readonly description?: string;
  }[];
  /** 当前上下文大小（token；ST getContext().maxContext = Number(max_context)） */
  maxContext?: number;
  /**
   * ST 世界书扫描（getContext().getWorldInfoPrompt，release 1.18.0 已核实）：
   * 把剧情文本包成单条消息委托 ST 匹配（ADR 0007）；旧版 ST 无此函数 → 插件降级空串。
   */
  getWorldInfoPrompt?: (
    chat: readonly unknown[],
    maxContext: number,
    isDryRun: boolean,
  ) => Promise<{ readonly worldInfoString: string }>;
  /** 随对话文件持久化的元数据对象（saveChat 全量重写聊天文件时携带，重命名自动跟随） */
  chatMetadata?: Record<string, unknown>;
  /** 防抖持久化 chatMetadata（script.js saveMetadataDebounced） */
  saveMetadataDebounced?: () => void;
  saveMetadata?: () => Promise<void>;
  getRequestHeaders?: () => Record<string, string>;
  /**
   * ST 全局扩展设置对象（extensions.js extension_settings，随 settings.json
   * 持久化）。插件设置写在该对象的 steMemory 命名空间下（见 settings/）。
   */
  extensionSettings?: Record<string, unknown>;
  /** ST 当前对话生成配置（openai.js oai_settings，st-context.js chatCompletionSettings）——
   * LLM 适配器（ticket 12）据此复用 ST 当前模型/密钥（密钥在服务端，插件永不见 key） */
  chatCompletionSettings?: Record<string, unknown>;
  /** ST getChatCompletionModel(settings)：按当前 source 返回模型名（st-context.js 暴露，
   * 映射表集中在 ST 侧，插件不复制 26 个 source 的模型字段映射） */
  getChatCompletionModel?: (settings: Record<string, unknown>) => string;
  /** 防抖持久化 extension_settings（script.js saveSettingsDebounced） */
  saveSettingsDebounced?: () => void;
  eventSource?: {
    readonly on: (event: string, handler: (...args: unknown[]) => void) => void;
  };
  eventTypes?: {
    readonly CHAT_CHANGED: string;
    readonly MESSAGE_SENT: string;
    readonly MESSAGE_RECEIVED: string;
    readonly GENERATION_STARTED?: string;
    readonly GENERATION_AFTER_COMMANDS?: string;
    readonly GENERATE_AFTER_DATA?: string;
    readonly GENERATION_ENDED?: string;
    readonly GENERATION_STOPPED?: string;
    readonly GROUP_WRAPPER_STARTED?: string;
    readonly GROUP_WRAPPER_FINISHED?: string;
    readonly MESSAGE_EDITED?: string;
    readonly MESSAGE_DELETED?: string;
  };
  /** ST 通用弹窗 API（public/scripts/popup.js 已核实） */
  callGenericPopup?: (
    content: string | HTMLElement,
    type?: number,
    inputValue?: string,
    options?: {
      okButton?: string | boolean;
      cancelButton?: string | boolean;
      wide?: boolean;
      wider?: boolean;
      large?: boolean;
    },
  ) => Promise<number | string | boolean | null | undefined>;
  /**
   * ST 新宏引擎（public/scripts/macros/macro-system.js 已核实，release 1.18.0）：
   * register(name, { handler, unnamedArgs, ... }) 的 name 是裸标识符（不含花括号），
   * 查找大小写不敏感；同名注册覆盖并警告；handler 严格同步（Promise 会被字符串化）；
   * 位置参数 unnamedArgs（{{name::arg}}，可选参数声明）随 register options 传入；
   * registry.unregisterMacro(name) 注销。记忆宏（ticket 15 / ADR 0004 + ticket 02）
   * 经此注册，带一个可选视图名参数（ADR 0025）。
   */
  macros?: {
    readonly register: (
      name: string,
      options: {
        readonly handler: (context: unknown) => string;
        readonly unnamedArgs?: readonly {
          readonly name: string;
          readonly optional?: boolean;
          readonly defaultValue?: string;
        }[];
      },
    ) => unknown;
    readonly registry?: {
      readonly unregisterMacro: (name: string) => boolean;
    };
  };
}

/**
 * 记忆空间绑定在 chatMetadata 里的键（ADR 0002 小指针，随对话文件走）。
 * 与 ST 既有 metadata 键（system_prompt / scenario / worldinfo / quickReply 等）
 * 无冲突；命名空间化的值对象 { version, spaceId } 便于未来演进。
 */
export const CHAT_METADATA_BINDING_KEY = "steMemory";
/** 记忆镜像在 chatMetadata 里的键（ticket 16 / ADR 0023）：独立键，不动绑定键——
 * 旧版本插件忽略新键（降级安全），绑定读取路径（三态 + unrecognized 防御）零改动。 */
export const CHAT_METADATA_MIRROR_KEY = "steMemoryMirror";
/** 清洗规则选择在 chatMetadata 里的键（ticket 22 / ADR 0011）：独立键，
 * 随对话文件走（重命名不丢），旧版本插件忽略新键（镜像键同款降级安全）。 */
// 沿用历史存储键以便读取并删除旧选择，v3 载荷改用 ruleId。
export const CHAT_METADATA_CLEANING_RULE_KEY = "steMemoryCleaningList";
/** 聊天 Scope 宏在 chatMetadata 里的键（双 Scope 宏系统，Phase 1）：独立键，随对话文件走。 */
export const CHAT_METADATA_CHAT_SCOPE_MACROS_KEY = "steMemoryChatMacros";
/** 对话级 Agent 预设覆盖在 chatMetadata 里的键：独立键，随对话文件走。 */
export const CHAT_METADATA_AGENT_PRESET_KEY = "steMemoryAgentPreset";

/** ST 事件桥：切换空间上下文，并在提示词构建前等待本次宏计算。 */
export interface StEventBridge {
  /** CHAT_CHANGED：切换对话 → 重新同步空间上下文 */
  onChatChanged(): void | Promise<void>;
  /** MESSAGE_SENT 返回本轮召回 Promise；MESSAGE_RECEIVED 保留消息通知入口。 */
  onMessageEvent(
    kind: "message_sent" | "message_received",
    floor?: number,
    generation?: GenerationIdentity,
  ): void | Promise<void>;
  onGenerationStarted?(
    type: unknown,
    options: {
      automatic_trigger?: boolean;
      signal?: AbortSignal;
      continuation: boolean;
      generation: GenerationIdentity;
    },
    dryRun: boolean,
  ): void;
  onGenerationAfterCommands?(
    type: unknown,
    options: { automatic_trigger?: boolean; generation: GenerationIdentity },
    dryRun: boolean,
  ): void | Promise<void>;
  onGenerationStopped?(generation: GenerationIdentity): void;
  onGenerationFinished?(dryRun: boolean, generation?: GenerationIdentity): void;
  shouldAwaitMacros?(): boolean;
  onGroupStarted?(): void;
  onGroupEnded?(): void;
  onMessageChanged?(): void;
  onGenerationEnded?(generation: GenerationIdentity): void;
}

interface HostGeneration {
  readonly identity: GenerationIdentity;
  readonly input: "user" | "none";
  readonly signal: AbortSignal | undefined;
  phase: "commands" | "input" | "preparing" | "active" | "ended" | "stopped";
}

interface PromptBarrier {
  readonly drained: Promise<void>;
  readonly drain: () => void;
  readonly removeAbortListener: () => void;
}

type PromptGate =
  | { readonly kind: "idle" }
  | {
      readonly kind: "preparing" | "ready" | "prompted" | "cancelled" | "draining";
      readonly generation: GenerationIdentity;
      readonly barrier: PromptBarrier;
    };

export interface HostGenerationState {
  readonly generation: GenerationIdentity | undefined;
  readonly phase: HostGeneration["phase"] | "idle";
  readonly prompt: PromptGate["kind"];
}

export type FloorJumpResult =
  | { readonly kind: "jumped" }
  | { readonly kind: "out-of-range"; readonly chatLength: number }
  | { readonly kind: "not-loaded" };

/** 按同步楼层读出的 ST 消息子集（证据 chip 悬停/长按摘录用；ST DOM 不测，薄层映射） */
export interface StChatMessage {
  /** 同步楼层（= 消息数组下标，ADR 0003） */
  readonly floor: number;
  /** 消息正文（ST mes 字段，含格式化标记的原文） */
  readonly content: string;
  /** 发送者名（角色名 / 用户侧显示名；缺失为空串） */
  readonly name: string;
  /** 是否用户消息（ST is_user） */
  readonly isUser: boolean;
  /** 填表输入的处理标记：只有 AI 输出允许清洗。 */
  readonly options: {
    readonly needCleaning: boolean;
  };
}

/**
 * ST 环境适配器：把 ST getContext() 包装成插件逻辑层（ChatSpaceManager）
 * 可用的端口（快照 / 绑定读写 / 事件桥 / 楼层跳转）。这是宿主侧薄层——
 * 逻辑判定在纯模块（floor-jump / chat-space-manager），此处只做字段映射与 DOM。
 *
 * 注意：ST 的 getContext() 每次调用都构造新对象（script.js 模块变量为活引用，
 * 切对话时 chat_metadata 会被整体替换），因此适配器持有 getContext 工厂而非
 * 一次性快照——每次读写都重取，保证 chatId / chatMetadata 是最新对话的。
 */
export class StChatAdapter {
  readonly #getContext: () => StContext;
  #generationSequence = 0;
  #startRevision = 0;
  #groupWrapper: { readonly type: unknown } | undefined;
  #generation: HostGeneration | undefined;
  #prompt: PromptGate = { kind: "idle" };

  constructor(getContext: () => StContext) {
    this.#getContext = getContext;
  }

  getGenerationState(): HostGenerationState {
    return {
      generation: this.#generation?.identity,
      phase: this.#generation?.phase ?? "idle",
      prompt: this.#prompt.kind,
    };
  }

  /** 直接调用 ST /hide 回调；身份检查与消息更新之间没有异步等待。 */
  async hideFloors(identity: string, to: number): Promise<void> {
    if (!Number.isInteger(to) || to < 0) {
      throw new Error("隐藏终点须为非负整数");
    }
    if (chatIdentityKey(this.getChatSnapshot()) !== identity) {
      return;
    }
    if (to >= this.chatMessageCount()) {
      throw new Error("隐藏范围已超出当前对话");
    }
    const hide = this.#getContext().SlashCommandParser?.commands.hide;
    if (!hide) {
      throw new Error("当前 ST 未提供 /hide 命令");
    }
    await hide.callback({}, `0-${to}`);
  }

  get autoFillStore(): AutoFillChatStore {
    return {
      read: () => {
        const raw = this.#getContext().chatMetadata?.steMemoryAutoFill;
        if (raw === undefined) {
          return { overrides: {}, pausedReason: null };
        }
        const state = raw as AutoFillChatState;
        return { ...state, overrides: migrateAutoFillSettings(state.overrides) };
      },
      write: (state) => {
        const context = this.#getContext();
        if (!context.chatMetadata) {
          throw new Error("当前聊天元数据尚未就绪");
        }
        context.chatMetadata.steMemoryAutoFill = state;
        context.saveMetadataDebounced?.();
      },
    };
  }

  latestAiFloor(): number {
    const chat = this.#getContext().chat ?? [];
    for (let floor = chat.length - 1; floor >= 0; floor -= 1) {
      const message = chat[floor] as { is_user?: boolean; is_system?: boolean; mes?: string };
      if (
        !message.is_user &&
        !message.is_system &&
        typeof message.mes === "string" &&
        message.mes.trim() !== ""
      ) {
        return floor;
      }
    }
    return -1;
  }

  /** 当前对话快照（空串 chatId 按未保存处理） */
  getChatSnapshot(): ChatSnapshot {
    const context = this.#getContext();
    return {
      chatId: context.chatId || undefined,
      characterId: context.characterId,
      groupId: context.groupId ?? null,
      characterName: context.name2,
    };
  }

  /** 捕获文件身份，后续保存即使切换对话也使用这个目标。 */
  captureFileTarget(): ChatFileTarget | undefined {
    const snapshot = this.getChatSnapshot();
    const identity = chatIdentityKey(snapshot);
    if (!identity || !snapshot.chatId) {
      return undefined;
    }
    if (snapshot.groupId != null && snapshot.groupId !== "") {
      return { kind: "group", identity, chatId: snapshot.chatId };
    }
    const context = this.#getContext();
    const avatarUrl = context.characters?.[Number(snapshot.characterId)]?.avatar;
    if (!avatarUrl) {
      throw new Error("无法确定当前对话的角色文件身份");
    }
    return { kind: "character", identity, chatId: snapshot.chatId, avatarUrl };
  }

  snapshotFileStore(storage: MemoryStorage): ChatSnapshotFileStore {
    return new StChatSnapshotFileStore({
      assertActive: (target) => {
        const current = this.captureFileTarget();
        if (
          current?.identity !== target.identity ||
          current.kind !== target.kind ||
          current.chatId !== target.chatId ||
          (target.kind === "character" &&
            (current.kind !== "character" || current.avatarUrl !== target.avatarUrl))
        ) {
          throw new Error("聊天已切换，请返回原聊天后保存");
        }
      },
      metadata: () => {
        const metadata = this.#getContext().chatMetadata;
        if (!metadata) {
          throw new Error("当前宿主没有聊天元数据");
        }
        return metadata;
      },
      publish: (data, options) => storage.publish(data, options),
      headers: () => {
        const headers = this.#getContext().getRequestHeaders;
        if (!headers) {
          throw new Error("当前宿主未提供聊天请求头");
        }
        return headers();
      },
    });
  }

  /**
   * Agent 提示词预设占位符展开用名字（ticket 17）：任务提交时快照一次。
   * 单角色 char = name2；群聊 char = 群名（用户决策，与 ST 内建 {{char}} 的
   * 「群聊 = 当前角色名」语义不同）；查不到群名/缺名字 = 空串。
   */
  getPromptNames(): AgentPromptNames {
    const context = this.#getContext();
    const inGroup = context.groupId != null && context.groupId !== "";
    const groupName = inGroup
      ? (context.groups ?? []).find((g) => g.id === context.groupId)?.name
      : undefined;
    return {
      user: context.name1 ?? "",
      char: inGroup ? (groupName ?? "") : (context.name2 ?? ""),
    };
  }

  /**
   * Agent 提示词预设占位符展开用卡片文本（消息编排扩展）：任务提交时快照一次。
   * charCard = 当前角色卡 description（单角色）；群聊 = 群成员角色卡
   * 「名字：描述」逐条拼接（{{char}} 群聊 = 群名，成员名字靠这里补）；
   * userCard = 当前 Persona 描述（powerUserSettings.persona_description，
   * ST 随 persona 切换同步）。查不到/缺字段 = 空串（不留占位符原文）。
   */
  getPromptSnapshot(): AgentPromptSnapshot {
    const context = this.#getContext();
    const characters = context.characters ?? [];
    const inGroup = context.groupId != null && context.groupId !== "";
    const group = inGroup
      ? (context.groups ?? []).find((g) => g.id === context.groupId)
      : undefined;
    let charCard = "";
    if (inGroup && group) {
      const lines: string[] = [];
      for (const memberRef of group.members ?? []) {
        // ST 群成员 = 角色卡 avatar 文件名数组（旧格式可能存名字）——与 ST
        // validateGroup/getGroupMembers 同判：avatar 或名字命中
        const card = characters.find((c) => c.avatar === memberRef || c.name === memberRef);
        const description = card?.description?.trim() ?? "";
        if (description === "") {
          continue;
        }
        lines.push(`${card?.name ?? ""}：${description}`);
      }
      charCard = lines.join("\n\n");
    } else if (context.characterId != null && !inGroup) {
      // ST characterId = this_chid = characters 数组下标（角色卡对象无 id 字段，
      // 下标即 id）
      const chid =
        typeof context.characterId === "number" ? context.characterId : Number(context.characterId);
      const card = Number.isInteger(chid) ? characters[chid] : undefined;
      charCard = card?.description?.trim() ?? "";
    }

    return {
      names: this.getPromptNames(),
      charCard,
      userCard: context.powerUserSettings?.persona_description?.trim() ?? "",
      worldbookText: "",
      msgText: "",
    };
  }

  /** 绑定只读取；新绑定与完整快照在指定文件同次保存成功后发布。 */
  get bindingStore(): ChatBindingStore {
    return { read: () => readChatSpaceBinding(this.#getContext().chatMetadata) };
  }

  /**
   * chatMetadata 清洗规则选择读写端口（ticket 22 / ADR 0011）：独立键小指针
   * {version:3, ruleId}；写入 undefined = 清除选择（删除键）。随对话文件走。
   */
  get cleaningRuleStore(): CleaningRuleStore {
    return {
      read: () => {
        const context = this.#getContext();
        const metadata = context.chatMetadata;
        const raw = metadata?.[CHAT_METADATA_CLEANING_RULE_KEY];
        const selection = readCleaningRuleSelection(raw);
        // 旧版选择随对话打开时清除，不再指向已丢弃的规则列表。
        if (raw !== undefined && selection === undefined && metadata) {
          delete metadata[CHAT_METADATA_CLEANING_RULE_KEY];
          context.saveMetadataDebounced?.();
        }
        return selection;
      },
      write: (ruleId) => {
        const context = this.#getContext();
        const metadata = context.chatMetadata;
        if (!metadata) {
          return;
        }
        if (ruleId === undefined) {
          delete metadata[CHAT_METADATA_CLEANING_RULE_KEY];
        } else {
          metadata[CHAT_METADATA_CLEANING_RULE_KEY] = formatCleaningRuleSelection(ruleId);
        }
        context.saveMetadataDebounced?.();
      },
    };
  }

  /**
   * 对话级 Agent 预设覆盖读写端口：undefined = 跟随全局活动预设。
   * 写入随对话文件持久化；指向已删除预设的悬空 id 保留，由解析侧回退全局。
   */
  get agentPresetStore(): AgentPresetSelectionStore {
    return {
      read: () => {
        const metadata = this.#getContext().chatMetadata;
        return readAgentPresetSelection(metadata?.[CHAT_METADATA_AGENT_PRESET_KEY]);
      },
      write: (presetId) => {
        const context = this.#getContext();
        const metadata = context.chatMetadata;
        if (!metadata) {
          return;
        }
        if (presetId === undefined) {
          delete metadata[CHAT_METADATA_AGENT_PRESET_KEY];
        } else {
          metadata[CHAT_METADATA_AGENT_PRESET_KEY] = formatAgentPresetSelection(presetId);
        }
        context.saveMetadataDebounced?.();
      },
    };
  }

  /**
   * 聊天 Scope 宏读写端口（双 Scope 宏系统，Phase 1）：独立键，随对话文件走。
   * 读取 = mergeChatScopeMacros（损坏数据逐项丢弃）；写入 = 覆盖整个对象 + 防抖持久化。
   */
  get chatScopeMacroStore(): {
    read(): readonly MemoryView[];
    write(macros: readonly MemoryView[]): void;
  } {
    return {
      read: () => {
        const raw = this.#getContext().chatMetadata?.[CHAT_METADATA_CHAT_SCOPE_MACROS_KEY];
        return mergeChatScopeMacros(raw);
      },
      write: (macros) => {
        const context = this.#getContext();
        const metadata = context.chatMetadata;
        if (!metadata) {
          return;
        }
        const store: ChatScopeMacroStore = { version: 1, macros };
        metadata[CHAT_METADATA_CHAT_SCOPE_MACROS_KEY] = store;
        context.saveMetadataDebounced?.();
      },
    };
  }

  /**
   * 记忆宏注册端口（ticket 15 / ADR 0004 + ticket 02 / ADR 0025）：name 为裸标识符
   * （含花括号会被 ST 校验拒绝）；宿主缺失 macros 时静默跳过（无宏引擎 = 无注入，
   * 不报错）。ST 调用 handler 时传入完整 MacroExecutionContext——插件只消费
   * 位置参数子集（unnamedArgs），适配器负责类型收窄。
   */
  get macroRegistration(): MemoryMacroRegistrationPort {
    return {
      register: (name, handler, args) => {
        const options: {
          readonly handler: (context: unknown) => string;
          readonly unnamedArgs?: readonly MemoryMacroArgSpec[];
        } = {
          handler: (context) => handler(context as MemoryMacroExecutionContext),
          ...(args !== undefined && args.length > 0 ? { unnamedArgs: args } : {}),
        };
        this.#getContext().macros?.register(name, options);
      },
      unregister: (name) => {
        this.#getContext().macros?.registry?.unregisterMacro(name);
      },
    };
  }

  /** 注册 ST 生命周期：生成等待宏计算，停止后的旧调用经拦截器退出。 */
  registerEventBridge(bridge: StEventBridge): void {
    const context = this.#getContext();
    const source = context.eventSource;
    const types = context.eventTypes;
    if (!source || !types) {
      return;
    }
    source.on(types.CHAT_CHANGED, () => {
      this.#startRevision++;
      this.#groupWrapper = undefined;
      this.#generation = undefined;
      const prompt = this.#prompt;
      if (prompt.kind !== "idle" && prompt.kind !== "prompted") {
        this.#prompt = { ...prompt, kind: "cancelled" };
        this.#getContext().stopGeneration?.();
      } else if (prompt.kind === "prompted") {
        this.#releasePrompt(prompt);
      }
      return bridge.onChatChanged();
    });
    source.on(types.MESSAGE_SENT, (floor) => {
      const generation = this.#generation;
      if (
        types.GENERATION_STARTED &&
        (!generation || generation.phase !== "input" || generation.input !== "user")
      ) {
        return;
      }
      if (generation) {
        generation.phase = "preparing";
      }
      const result = generation
        ? bridge.onMessageEvent("message_sent", floor as number, generation.identity)
        : bridge.onMessageEvent("message_sent", floor as number);
      return this.#trackMacroEvaluation(result, bridge, generation);
    });
    if (types.GENERATION_STARTED) {
      source.on(types.GENERATION_STARTED, async (type, options, dryRun) => {
        if (dryRun === true || type === "quiet" || type === "impersonate") {
          return;
        }
        const groupId = this.#getContext().groupId;
        // 群聊外层 Generate 只委托 wrapper，不构建提示词，也没有自己的回复。
        if (groupId != null && groupId !== "" && !this.#groupWrapper) {
          return;
        }
        const normalizedType =
          this.#groupWrapper?.type === "regenerate" && type === "normal" ? "regenerate" : type;
        const revision = ++this.#startRevision;
        const chatIdentity = chatIdentityKey(this.getChatSnapshot());
        const generationOptions = options as { automatic_trigger?: boolean; signal?: AbortSignal };
        const previous = this.#prompt;
        // STARTED 返回后 ST 才更换全局 controller；被取消的旧调用先经拦截器退出。
        if (
          previous.kind === "preparing" ||
          previous.kind === "ready" ||
          previous.kind === "cancelled" ||
          previous.kind === "draining"
        ) {
          if (previous.kind !== "draining") {
            this.#prompt = { ...previous, kind: "cancelled" };
          }
          this.#getContext().stopGeneration?.();
          await previous.barrier.drained;
          if (
            revision !== this.#startRevision ||
            chatIdentity !== chatIdentityKey(this.getChatSnapshot())
          ) {
            // ST await emit(STARTED) 后会继续命令和提示词构建；失效调用必须在此退出。
            throw new DOMException("Generation was superseded before admission", "AbortError");
          }
        }
        const current = this.#generation;
        const continuation =
          current?.phase === "active" &&
          (this.#prompt.kind === "idle" || this.#prompt.kind === "prompted");
        const identity = continuation
          ? current.identity
          : {
              id: ++this.#generationSequence,
              chatIdentity,
            };
        if (!continuation && this.#prompt.kind !== "idle") {
          this.#releasePrompt(this.#prompt);
        }
        const generation: HostGeneration = {
          identity,
          phase: "commands",
          input:
            !continuation &&
            !generationOptions.automatic_trigger &&
            (normalizedType === undefined || normalizedType === "normal")
              ? "user"
              : "none",
          signal: generationOptions.signal,
        };
        this.#generation = generation;
        bridge.onGenerationStarted?.(
          normalizedType,
          { ...generationOptions, continuation, generation: identity },
          false,
        );
      });
    }
    if (types.GENERATION_AFTER_COMMANDS) {
      source.on(types.GENERATION_AFTER_COMMANDS, (type, options, dryRun) => {
        if (dryRun === true || type === "quiet" || type === "impersonate") {
          return;
        }
        const groupId = this.#getContext().groupId;
        if (groupId != null && groupId !== "" && !this.#groupWrapper) {
          return;
        }
        const normalizedType =
          this.#groupWrapper?.type === "regenerate" && type === "normal" ? "regenerate" : type;
        const generation = this.#generation;
        if (!generation || generation.phase !== "commands") {
          return;
        }
        generation.phase = "input";
        const result = bridge.onGenerationAfterCommands?.(
          normalizedType,
          {
            ...(options as { automatic_trigger?: boolean }),
            generation: generation.identity,
          },
          false,
        );
        return this.#trackMacroEvaluation(result, bridge, generation);
      });
    }
    if (types.GENERATE_AFTER_DATA) {
      source.on(types.GENERATE_AFTER_DATA, (_data, dryRun) => {
        if (dryRun === true) {
          return bridge.onGenerationFinished?.(true);
        }
        const prompt = this.#prompt;
        if (prompt.kind !== "idle" && prompt.kind !== "prompted") {
          return;
        }
        const generation = this.#generation;
        if (generation && generation.phase !== "ended" && generation.phase !== "stopped") {
          return bridge.onGenerationFinished?.(false, generation.identity);
        }
      });
    }
    if (types.GENERATION_ENDED) {
      source.on(types.GENERATION_ENDED, () => {
        // ST 的全局 UI 结束事件没有调用身份；前台宏等待期间不能据此结束本轮。
        const prompt = this.#prompt;
        if (prompt.kind !== "idle" && prompt.kind !== "prompted") {
          return;
        }
        const generation = this.#generation;
        if (!generation || generation.phase === "ended" || generation.phase === "stopped") {
          return;
        }
        generation.phase = "ended";
        if (prompt.kind === "prompted") {
          this.#releasePrompt(prompt);
        }
        // 保留 ended 身份，允许先 ENDED 后 MESSAGE_RECEIVED 的同轮消息配对。
        bridge.onGenerationFinished?.(false, generation.identity);
        bridge.onGenerationEnded?.(generation.identity);
      });
    }
    if (types.GENERATION_STOPPED) {
      source.on(types.GENERATION_STOPPED, () => this.#stopOwnedGeneration(bridge));
    }
    if (types.GROUP_WRAPPER_STARTED) {
      source.on(types.GROUP_WRAPPER_STARTED, (options) => {
        this.#groupWrapper = { type: (options as { type: unknown }).type };
        this.#generation = undefined;
        return bridge.onGroupStarted?.();
      });
    }
    if (types.GROUP_WRAPPER_FINISHED) {
      source.on(types.GROUP_WRAPPER_FINISHED, () => {
        this.#groupWrapper = undefined;
        return bridge.onGroupEnded?.();
      });
    }
    if (types.MESSAGE_EDITED) {
      source.on(types.MESSAGE_EDITED, () => bridge.onMessageChanged?.());
    }
    if (types.MESSAGE_DELETED) {
      source.on(types.MESSAGE_DELETED, () => bridge.onMessageChanged?.());
    }
    source.on(types.MESSAGE_RECEIVED, (floor, type) => {
      if (type === "quiet" || type === "impersonate" || type === "first_message") {
        return;
      }
      const generation = this.#generation;
      if (
        generation &&
        generation.phase !== "stopped" &&
        generation.identity.chatIdentity === chatIdentityKey(this.getChatSnapshot())
      ) {
        return bridge.onMessageEvent("message_received", floor as number, generation.identity);
      }
      return bridge.onMessageEvent("message_received", floor as number);
    });
  }

  #stopOwnedGeneration(bridge: StEventBridge, expected?: GenerationIdentity): void {
    const generation = this.#generation;
    if (
      !generation ||
      generation.phase === "stopped" ||
      (expected !== undefined && generation.identity !== expected)
    ) {
      return;
    }
    generation.phase = "stopped";
    const prompt = this.#prompt;
    if (prompt.kind !== "idle" && prompt.generation === generation.identity) {
      if (prompt.kind === "prompted") {
        this.#releasePrompt(prompt);
      } else if (prompt.kind !== "draining") {
        this.#prompt = { ...prompt, kind: "cancelled" };
      }
    }
    bridge.onGenerationStopped?.(generation.identity);
  }

  #trackMacroEvaluation(
    result: void | Promise<void>,
    bridge: StEventBridge,
    generation: HostGeneration | undefined,
  ): void | Promise<void> {
    if (
      !result ||
      !bridge.shouldAwaitMacros?.() ||
      !generation ||
      this.#generation !== generation
    ) {
      return result;
    }
    if (this.#prompt.kind !== "idle") {
      this.#releasePrompt(this.#prompt);
    }
    const completion = Promise.withResolvers<void>();
    generation.phase = "preparing";
    const aborted = () => this.#stopOwnedGeneration(bridge, generation.identity);
    const barrier: PromptBarrier = {
      drained: completion.promise,
      drain: completion.resolve,
      removeAbortListener: () => generation.signal?.removeEventListener("abort", aborted),
    };
    this.#prompt = { kind: "preparing", generation: generation.identity, barrier };
    generation.signal?.addEventListener("abort", aborted, { once: true });
    if (generation.signal?.aborted) {
      aborted();
    }
    const settled = () => {
      const prompt = this.#prompt;
      if (prompt.kind === "preparing" && prompt.barrier === barrier) {
        this.#prompt = { ...prompt, kind: "ready" };
      }
    };
    void result.then(settled, () => {
      const prompt = this.#prompt;
      if (prompt.kind !== "idle" && prompt.barrier === barrier) {
        this.#stopOwnedGeneration(bridge, generation.identity);
        // 宿主 await 已拒绝，旧调用不会再到达提示词拦截器。
        this.#releasePrompt(prompt);
      }
    });
    return result;
  }

  #releasePrompt(prompt: Exclude<PromptGate, { kind: "idle" }>): void {
    prompt.barrier.removeAbortListener();
    if (this.#prompt.kind !== "idle" && this.#prompt.barrier === prompt.barrier) {
      this.#prompt = { kind: "idle" };
    }
    prompt.barrier.drain();
  }

  clearLegacyRecall(): void {
    const context = this.#getContext();
    if (context.chatMetadata && Object.hasOwn(context.chatMetadata, "steMemoryRecall")) {
      delete context.chatMetadata.steMemoryRecall;
      context.saveMetadataDebounced?.();
    }
  }

  /** ST 的提示词拦截入口；取消中的旧发送必须在新 STARTED 放行前退出。 */
  interceptGeneration(
    abort: (immediately: boolean) => void,
    type: unknown,
  ): GenerationIdentity | undefined {
    if (type === "quiet" || type === "impersonate") {
      return;
    }
    const prompt = this.#prompt;
    if (prompt.kind === "cancelled" || prompt.kind === "draining") {
      abort(true);
      if (prompt.kind === "draining") {
        return;
      }
      this.#prompt = { ...prompt, kind: "draining" };
      // 让 ST 先执行拦截器后的 unblockGeneration，下一任务再放行新 STARTED。
      // 否则旧调用发出的 ENDED 会把新调用的状态清掉。
      setTimeout(() => {
        this.#releasePrompt(prompt);
      }, 0);
      return;
    }
    const generation = this.#generation;
    if (!generation || generation.phase === "ended" || generation.phase === "stopped") {
      return;
    }
    generation.phase = "active";
    if (prompt.kind !== "idle") {
      this.#prompt = { ...prompt, kind: "prompted" };
    }
    return generation.identity;
  }

  /**
   * 按同步楼层跳转 ST 对应消息（证据楼层 chip 的底层能力）。
   * 越界（楼层不在当前已加载对话内）返回 out-of-range 由 UI 提示；消息块未加载
   * （楼层在 chat 内但 DOM 没有对应块，或非浏览器环境）返回 not-loaded。
   */
  scrollToFloor(floor: number): FloorJumpResult {
    const chatLength = this.#getContext().chat?.length ?? 0;
    const decision = resolveFloorJump(floor, chatLength);
    if (decision.kind !== "ok") {
      return decision;
    }
    return scrollToMessageElement(floor);
  }

  /**
   * 按同步楼层读取 ST 消息子集（证据 chip 的原文摘录数据源）。
   * 楼层越界 / 消息对象缺失 / 正文非字符串 → undefined（由 UI 决定提示）。
   * ST 1.18 消息对象形状（public/scripts 已核实）：{ mes: string, name: string,
   * is_user: boolean, is_system: boolean, ... }——此处只做字段映射，不校验其余属性。
   */
  getMessageAt(floor: number): StChatMessage | undefined {
    const chat = this.#getContext().chat;
    if (!Array.isArray(chat) || !Number.isInteger(floor) || floor < 0 || floor >= chat.length) {
      return undefined;
    }
    const message = chat[floor];
    if (typeof message !== "object" || message === null) {
      return undefined;
    }
    const record = message as Record<string, unknown>;
    if (typeof record.mes !== "string") {
      return undefined;
    }
    // 酒馆也用 is_system 隐藏旧楼层。保留生成信息的历史回复仍须按 AI 正文清洗。
    const extra = record.extra as { api?: unknown; model?: unknown } | undefined;
    const generated = typeof extra?.api === "string" && typeof extra.model === "string";
    return {
      floor,
      content: record.mes,
      name: typeof record.name === "string" ? record.name : "",
      isUser: record.is_user === true,
      // 清洗只针对 AI 输出；用户消息与系统消息保持原文。
      options: {
        needCleaning: record.is_user !== true && (record.is_system !== true || generated),
      },
    };
  }

  /** 当前对话消息总数（填表任务范围上限 = chatMessageCount - 1；无聊天数组按 0）。 */
  chatMessageCount(): number {
    const chat = this.#getContext().chat;
    return Array.isArray(chat) ? chat.length : 0;
  }

  /**
   * ST 通用弹窗 API 封装（分支检测弹窗等）。
   * 返回值语义与 ST callGenericPopup 一致：
   * - POPUP_RESULT.AFFIRMATIVE (1) = 用户点击确定/自定义按钮1
   * - POPUP_RESULT.NEGATIVE (0) = 用户点击取消
   * - POPUP_RESULT.CANCELLED (null) = 用户关闭弹窗
   */
  async showPopup(
    content: string,
    options: {
      type?: number;
      okButton?: string;
      cancelButton?: string;
      wide?: boolean;
    } = {},
  ): Promise<number | string | boolean | null | undefined> {
    const context = this.#getContext();
    if (!context.callGenericPopup) {
      // ST 版本不支持 callGenericPopup，降级为 confirm
      return window.confirm(content) ? 1 : 0;
    }
    return context.callGenericPopup(content, options.type ?? 2, "", {
      okButton: options.okButton,
      cancelButton: options.cancelButton,
      wide: options.wide,
    });
  }

  /** 当前对话身份（ST chatId；未保存对话为 undefined）——填表任务的对话切换检测。 */
  chatId(): string | undefined {
    return this.#getContext().chatId || undefined;
  }

  /**
   * 填表任务消息来源：闭区间 [from, to] 楼层升序的消息（含格式化标记的原文），
   * 越界/缺正文楼层跳过（漂移接受，ADR 0003）。getMessageAt 的批量形态。
   */
  messagesInRange(from: number, to: number): readonly StChatMessage[] {
    const messages: StChatMessage[] = [];
    for (let floor = from; floor <= to; floor += 1) {
      const message = this.getMessageAt(floor);
      if (message) {
        messages.push(message);
      }
    }
    return messages;
  }

  /**
   * 最近 count 条消息（楼层升序；空对话或非正 count 返回空）——
   * 清洗测试「从当前对话载入」（ticket 27）的数据源，与填表任务同源。
   */
  recentMessages(count: number): readonly StChatMessage[] {
    const total = this.chatMessageCount();
    if (total === 0) {
      return [];
    }
    const from = Math.max(0, total - count);
    return this.messagesInRange(from, total - 1);
  }

  /** Public story input: filter excluded kinds before selecting the latest window. */
  recentStoryMessages(count: number): readonly MemoryChatMessage[] {
    const chat = this.#getContext().chat;
    if (!Array.isArray(chat)) {
      throw new Error("当前聊天消息尚未就绪");
    }
    const messages: MemoryChatMessage[] = [];
    for (let floor = chat.length - 1; floor >= 0 && messages.length < count; floor--) {
      const message = chat[floor] as {
        name: string;
        mes: string;
        is_user?: boolean;
        is_system?: boolean;
        is_hidden?: boolean;
        extra?: { type?: string; tool_invocations?: readonly unknown[] };
      };
      const narrator = message.extra?.type === "narrator";
      if (message.is_hidden || message.extra?.tool_invocations || message.is_system) {
        continue;
      }
      if (typeof message.mes !== "string" || typeof message.name !== "string") {
        throw new Error(`聊天第 ${floor} 楼缺少正文或发送者`);
      }
      messages.push({
        floor,
        name: message.name,
        role: narrator ? "narrator" : message.is_user ? "user" : "assistant",
        content: message.mes,
      });
    }
    return messages.reverse();
  }
}

/** 读取 chatMetadata 里的绑定：键缺失 = none；键存在但值无法识别（损坏/未来版本）= unrecognized */
function readChatSpaceBinding(metadata: Record<string, unknown> | undefined): ChatBindingStoreRead {
  const raw = metadata?.[CHAT_METADATA_BINDING_KEY];
  if (raw === undefined) {
    return { kind: "none" };
  }
  if (isChatSpaceBinding(raw)) {
    return { kind: "bound", binding: raw };
  }
  return { kind: "unrecognized" };
}

export function isChatSpaceBinding(value: unknown): value is ChatSpaceBinding {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  // v1: version === 1 且有 spaceId
  if (candidate.version === 1 && typeof candidate.spaceId === "string") {
    return true;
  }
  // v2: version === 2 且有 spaceId 和 chatIdentity
  if (
    candidate.version === 2 &&
    typeof candidate.spaceId === "string" &&
    typeof candidate.chatIdentity === "string"
  ) {
    return true;
  }
  return false;
}

/** DOM 部分：ST 消息块 `.mes[mesid="N"]`（下标 = 同步楼层）。ST DOM 不测（测试决策）。 */
function scrollToMessageElement(floor: number): FloorJumpResult {
  if (typeof document === "undefined") {
    return { kind: "not-loaded" };
  }
  const container = document.getElementById("chat");
  const element = document.querySelector(`#chat .mes[mesid="${floor}"]`);
  if (!(container instanceof HTMLElement) || !(element instanceof HTMLElement)) {
    return { kind: "not-loaded" };
  }
  // 与 ST 自身 /scroll-to-message 同法（slash-commands.js）：容器内相对滚动 + 高亮；
  // 动效尊重 reduced-motion（spec UI 契约：动效只留抽屉开合与同步状态变化）
  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  const elementRect = element.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  container.scrollTo({
    top: elementRect.top - containerRect.top + container.scrollTop,
    behavior: reducedMotion ? "auto" : "smooth",
  });
  element.classList.add("stm-floor-flash");
  window.setTimeout(() => element.classList.remove("stm-floor-flash"), 2000);
  return { kind: "jumped" };
}
