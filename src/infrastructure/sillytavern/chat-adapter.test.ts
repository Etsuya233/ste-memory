import { describe, expect, it, vi } from "vitest";
import { MemoryStorage } from "./memory-storage.ts";
import { readFileSync } from "node:fs";
import type { MemorySpaceId } from "../../features/memory/index.ts";
import type { ChatSpaceBinding } from "../../features/chat-binding/chat-space-manager.ts";
import {
  CHAT_METADATA_BINDING_KEY,
  CHAT_METADATA_CLEANING_RULE_KEY,
  CHAT_METADATA_CHAT_SCOPE_MACROS_KEY,
  StChatAdapter,
  type StContext,
  type StEventBridge,
} from "./chat-adapter.ts";

const BINDING: ChatSpaceBinding = {
  version: 1,
  spaceId: "space-1" as MemorySpaceId,
};

it("角色索引与聊天名相同时仍核对角色文件", async () => {
  const characters = [{ avatar: "alice.png" }];
  const context = fakeContext({ characterId: 0, characters });
  const adapter = new StChatAdapter(() => context);
  const files = adapter.snapshotFileStore(new MemoryStorage());
  const target = adapter.captureFileTarget()!;
  await expect(files.read(target)).resolves.toBeUndefined();
  characters[0]!.avatar = "other.png";
  await expect(files.read(target)).rejects.toThrow("聊天已切换");
});

describe("StChatAdapter.recentStoryMessages", () => {
  it("selects the latest eligible window, retaining normal narrator and excluding hidden narrator", () => {
    const { adapter } = stableAdapter({
      chat: [
        { name: "角色", mes: "窗口外的旧消息" },
        { name: "用户", mes: "你好", is_user: true },
        { name: "系统", mes: "系统消息", is_system: true },
        { name: "旁白", mes: "正常旁白", extra: { type: "narrator" } },
        { name: "旁白", mes: "隐藏旁白", is_system: true, extra: { type: "narrator" } },
        { name: "角色", mes: "工具调用", extra: { tool_invocations: [] } },
        { name: "角色", mes: "隐藏消息", is_hidden: true },
        {
          name: "角色",
          mes: "当前正文",
          swipes: ["旧分支", "当前正文"],
          extra: { reasoning: "思考" },
        },
      ],
    });
    expect(adapter.recentStoryMessages(3)).toEqual([
      { floor: 1, name: "用户", role: "user", content: "你好" },
      { floor: 3, name: "旁白", role: "narrator", content: "正常旁白" },
      { floor: 7, name: "角色", role: "assistant", content: "当前正文" },
    ]);
  });
});

/** 建一个可变 fake ST 上下文（adapter 持有 getContext 工厂，测试可中途改字段模拟 ST 行为） */
function fakeContext(overrides: Partial<StContext> = {}): StContext & {
  chatMetadata: Record<string, unknown>;
} {
  const chatMetadata: Record<string, unknown> = {};
  return {
    chatId: "story",
    characterId: 3,
    groupId: null,
    name2: "爱丽丝",
    chat: [],
    chatMetadata,
    ...overrides,
  };
}

/** 稳定上下文 + 绑定其上的 adapter（每次访问都重取同一对象） */
function stableAdapter(overrides: Partial<StContext> = {}) {
  const context = fakeContext(overrides);
  return { context, adapter: new StChatAdapter(() => context) };
}

describe("StChatAdapter.getChatSnapshot（对话快照）", () => {
  it("映射 chatId / groupId / name2 / characterId", () => {
    const { adapter } = stableAdapter();
    expect(adapter.getChatSnapshot()).toEqual({
      chatId: "story",
      characterId: 3,
      groupId: null,
      characterName: "爱丽丝",
    });
  });

  it("每次调用重取上下文：切对话后快照跟随（ST getContext 每次构造新对象）", () => {
    const { context, adapter } = stableAdapter();
    context.chatId = "other";
    expect(adapter.getChatSnapshot().chatId).toBe("other");
  });

  it("空串 chatId 按未保存处理（undefined）", () => {
    const { adapter } = stableAdapter({ chatId: "" });
    expect(adapter.getChatSnapshot().chatId).toBeUndefined();
  });

  it("群聊快照：groupId 有值、characterId 为 undefined", () => {
    const { adapter } = stableAdapter({
      groupId: "g1",
      characterId: undefined,
      name2: undefined,
    });
    expect(adapter.getChatSnapshot()).toEqual({
      chatId: "story",
      characterId: undefined,
      groupId: "g1",
      characterName: undefined,
    });
  });
});

describe("StChatAdapter.bindingStore（chatMetadata 绑定读写）", () => {
  it("绑定仅读取，metadata不通过独立绑定保存修改", () => {
    const saveMetadataDebounced = vi.fn();
    const { context, adapter } = stableAdapter({ saveMetadataDebounced });
    expect(adapter.bindingStore.read()).toEqual({ kind: "none" });
    context.chatMetadata[CHAT_METADATA_BINDING_KEY] = BINDING;
    expect(adapter.bindingStore.read()).toEqual({ kind: "bound", binding: BINDING });
    expect(saveMetadataDebounced).not.toHaveBeenCalled();
  });

  it("损坏的绑定值（version 不符 / spaceId 非字符串）= unrecognized，而非 none", () => {
    const { context, adapter } = stableAdapter();
    context.chatMetadata[CHAT_METADATA_BINDING_KEY] = { version: 2, spaceId: "space-1" };
    expect(adapter.bindingStore.read()).toEqual({ kind: "unrecognized" });

    context.chatMetadata[CHAT_METADATA_BINDING_KEY] = { version: 1, spaceId: 42 };
    expect(adapter.bindingStore.read()).toEqual({ kind: "unrecognized" });

    context.chatMetadata[CHAT_METADATA_BINDING_KEY] = "not-an-object";
    expect(adapter.bindingStore.read()).toEqual({ kind: "unrecognized" });
  });
});

describe("StChatAdapter.cleaningRuleStore（清洗列表选择读写，ticket 22 / ADR 0011）", () => {
  it("写入 {version:1,listId} 信封 + 触发防抖持久化；读回 listId；清除 = 删除键", () => {
    const saveMetadataDebounced = vi.fn();
    const { context, adapter } = stableAdapter({ saveMetadataDebounced });

    expect(adapter.cleaningRuleStore.read()).toBeUndefined();
    adapter.cleaningRuleStore.write("l1");

    expect(context.chatMetadata[CHAT_METADATA_CLEANING_RULE_KEY]).toEqual({
      version: 3,
      ruleId: "l1",
    });
    expect(adapter.cleaningRuleStore.read()).toBe("l1");
    expect(context.chatMetadata[CHAT_METADATA_BINDING_KEY]).toBeUndefined(); // 键独立
    expect(saveMetadataDebounced).toHaveBeenCalledTimes(1);

    adapter.cleaningRuleStore.write(undefined);
    expect(context.chatMetadata[CHAT_METADATA_CLEANING_RULE_KEY]).toBeUndefined();
    expect(adapter.cleaningRuleStore.read()).toBeUndefined();
  });

  it("打开旧对话时删除旧选择并保存，对话切换后继续清理", () => {
    const saveMetadataDebounced = vi.fn();
    const { context, adapter } = stableAdapter({ saveMetadataDebounced });
    context.chatMetadata[CHAT_METADATA_CLEANING_RULE_KEY] = { version: 1, ruleId: "old" };
    context.chatMetadata[CHAT_METADATA_BINDING_KEY] = { version: 1, spaceId: "s1" };
    expect(adapter.cleaningRuleStore.read()).toBeUndefined();
    expect(context.chatMetadata[CHAT_METADATA_CLEANING_RULE_KEY]).toBeUndefined();
    expect(context.chatMetadata[CHAT_METADATA_BINDING_KEY]).toEqual({ version: 1, spaceId: "s1" });
    adapter.cleaningRuleStore.read();
    expect(saveMetadataDebounced).toHaveBeenCalledTimes(1);
    context.chatMetadata = { [CHAT_METADATA_CLEANING_RULE_KEY]: { version: 1, ruleId: "other" } };
    expect(adapter.cleaningRuleStore.read()).toBeUndefined();
    expect(saveMetadataDebounced).toHaveBeenCalledTimes(2);
  });

  it("损坏值（版本不符/非对象）= 未选择；无 chatMetadata 时不报错", () => {
    const { context, adapter } = stableAdapter();
    context.chatMetadata[CHAT_METADATA_CLEANING_RULE_KEY] = { version: 1, ruleId: "l1" };
    expect(adapter.cleaningRuleStore.read()).toBeUndefined();
    context.chatMetadata[CHAT_METADATA_CLEANING_RULE_KEY] = "junk";
    expect(adapter.cleaningRuleStore.read()).toBeUndefined();

    const { adapter: noMetadata } = stableAdapter({ chatMetadata: undefined });
    expect(() => {
      noMetadata.cleaningRuleStore.write("l1");
      noMetadata.cleaningRuleStore.read();
    }).not.toThrow();
  });
});

describe("StChatAdapter.chatScopeMacroStore（聊天 Scope 宏读写）", () => {
  it("写入后读回同值；写入即触发 saveMetadataDebounced 且键独立于绑定键", () => {
    const saveMetadataDebounced = vi.fn();
    const { context, adapter } = stableAdapter({ saveMetadataDebounced });
    const macros = [
      { name: "聊天视图", tableKey: "characters", condition: null, limit: 5, projection: ["name"] },
    ];

    expect(adapter.chatScopeMacroStore.read()).toEqual([]);
    adapter.chatScopeMacroStore.write(macros);

    expect(context.chatMetadata[CHAT_METADATA_CHAT_SCOPE_MACROS_KEY]).toEqual({
      version: 1,
      macros,
    });
    expect(adapter.chatScopeMacroStore.read()).toEqual(macros);
    expect(context.chatMetadata[CHAT_METADATA_BINDING_KEY]).toBeUndefined(); // 键独立
    expect(saveMetadataDebounced).toHaveBeenCalledTimes(1);
  });

  it("无 chatMetadata / 无 saveMetadataDebounced 时不报错", () => {
    const { adapter } = stableAdapter({ chatMetadata: undefined });
    expect(() => {
      adapter.chatScopeMacroStore.write([
        { name: "测试", tableKey: "t", condition: null, limit: 10, projection: [] },
      ]);
      adapter.chatScopeMacroStore.read();
    }).not.toThrow();
  });

  it("损坏旧宏与未知版本报错，原数据保留", () => {
    const { context, adapter } = stableAdapter();
    context.chatMetadata[CHAT_METADATA_CHAT_SCOPE_MACROS_KEY] = { version: 2, macros: [] };
    expect(() => adapter.chatScopeMacroStore.read()).toThrow("原始数据已保留");
    context.chatMetadata[CHAT_METADATA_CHAT_SCOPE_MACROS_KEY] = "junk";
    expect(() => adapter.chatScopeMacroStore.read()).toThrow("原始数据已保留");
  });

  it("损坏旧视图不能静默丢弃", () => {
    const { context, adapter } = stableAdapter();
    context.chatMetadata[CHAT_METADATA_CHAT_SCOPE_MACROS_KEY] = {
      version: 1,
      macros: [
        { name: "非法 名", tableKey: "t", condition: null, limit: 10, projection: [] },
        { name: "有效", tableKey: "t", condition: null, limit: 10, projection: [] },
      ],
    };
    expect(() => adapter.chatScopeMacroStore.read()).toThrow("空白");
    expect(context.chatMetadata[CHAT_METADATA_CHAT_SCOPE_MACROS_KEY]).toMatchObject({
      macros: [{ name: "非法 名" }, { name: "有效" }],
    });
  });
});

describe("StChatAdapter.registerEventBridge（事件桥）", () => {
  function fakeEventSource() {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    return {
      handlers,
      eventSource: {
        on: vi.fn(
          (event: string, handler: (...args: unknown[]) => void) =>
            void handlers.set(event, handler),
        ),
      },
      eventTypes: {
        CHAT_CHANGED: "chat_id_changed",
        MESSAGE_SENT: "message_sent",
        MESSAGE_RECEIVED: "message_received",
      },
    };
  }

  it("注册 CHAT_CHANGED / MESSAGE_SENT / MESSAGE_RECEIVED 三个事件", () => {
    const { handlers, eventSource, eventTypes } = fakeEventSource();
    const { adapter } = stableAdapter({ eventSource, eventTypes });
    const bridge: StEventBridge = { onChatChanged: vi.fn(), onMessageEvent: vi.fn() };

    adapter.registerEventBridge(bridge);

    expect(eventSource.on).toHaveBeenCalledTimes(3);
    expect(handlers.has("chat_id_changed")).toBe(true);
    expect(handlers.has("message_sent")).toBe(true);
    expect(handlers.has("message_received")).toBe(true);
  });

  it("CHAT_CHANGED 触发 onChatChanged；消息事件触发 onMessageEvent（发送保留消息下标与等待Promise）", async () => {
    const { handlers, eventSource, eventTypes } = fakeEventSource();
    const { adapter } = stableAdapter({ eventSource, eventTypes });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bridge: StEventBridge = { onChatChanged: vi.fn(), onMessageEvent: vi.fn(() => waiting) };
    adapter.registerEventBridge(bridge);

    handlers.get("chat_id_changed")!("story");
    const returned = handlers.get("message_sent")!(3);
    expect(returned).toBe(waiting);
    let settled = false;
    void waiting.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    handlers.get("message_received")!(4, "normal");

    expect(bridge.onChatChanged).toHaveBeenCalledTimes(1);
    expect(bridge.onMessageEvent).toHaveBeenCalledWith("message_sent", 3);
    expect(bridge.onMessageEvent).toHaveBeenCalledWith("message_received", 4);
    expect(bridge.onMessageEvent).toHaveBeenCalledTimes(2);
    release();
    await returned;
    expect(settled).toBe(true);
  });

  function macroBridge() {
    const fake = fakeEventSource();
    const eventTypes = {
      ...fake.eventTypes,
      GENERATION_STARTED: "started",
      GENERATION_AFTER_COMMANDS: "after_commands",
      GENERATION_ENDED: "ended",
      GENERATE_AFTER_DATA: "data",
      GENERATION_STOPPED: "stopped",
      GROUP_WRAPPER_STARTED: "group_started",
      GROUP_WRAPPER_FINISHED: "group_finished",
    };
    const stopGeneration = vi.fn(() => {
      fake.handlers.get("ended")!();
      fake.handlers.get("stopped")!();
      return true;
    });
    const { adapter, context } = stableAdapter({
      eventSource: fake.eventSource,
      eventTypes,
      stopGeneration,
    });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bridge: StEventBridge = {
      onChatChanged: vi.fn(() => {
        stopGeneration();
      }),
      onMessageEvent: vi.fn(() => waiting),
      onGenerationStarted: vi.fn(),
      onGenerationFinished: vi.fn(),
      onGenerationEnded: vi.fn(),
      onGenerationStopped: vi.fn(() => {
        release();
      }),
      shouldAwaitMacros: () => true,
    };
    adapter.registerEventBridge(bridge);
    return { adapter, context, bridge, handlers: fake.handlers, stopGeneration, release };
  }

  it("命令阶段的发送不召回；经过提示词构建后的normal递归保留同轮资格", async () => {
    const { adapter, bridge, handlers, release } = macroBridge();
    await handlers.get("started")!("normal", {}, false);
    handlers.get("message_sent")!(2);
    expect(bridge.onMessageEvent).not.toHaveBeenCalled();
    handlers.get("after_commands")!("normal", {}, false);
    const sent = handlers.get("message_sent")!(2);
    release();
    await sent;
    adapter.interceptGeneration(vi.fn(), "normal");
    await handlers.get("started")!("normal", {}, false);
    expect(bridge.onGenerationStarted).toHaveBeenLastCalledWith(
      "normal",
      { continuation: true, generation: adapter.getGenerationState().generation },
      false,
    );
  });

  it("停止等待后新STARTED等待旧拦截器退出，旧ENDED不会清新发送", async () => {
    const { adapter, bridge, handlers, stopGeneration } = macroBridge();
    await handlers.get("started")!("normal", {}, false);
    handlers.get("after_commands")!("normal", {}, false);
    const sent = handlers.get("message_sent")!(2);
    stopGeneration();
    const next = handlers.get("started")!("normal", {}, false);
    await sent;
    await Promise.resolve();
    expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(1);
    const abort = vi.fn();
    adapter.interceptGeneration(abort, "normal");
    expect(abort).toHaveBeenCalledWith(true);
    handlers.get("ended")!();
    await next;
    expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(2);
    expect(bridge.onGenerationStarted).toHaveBeenLastCalledWith(
      "normal",
      { continuation: false, generation: adapter.getGenerationState().generation },
      false,
    );
  });
  it("manifest使取消门禁先于提前终止的第三方拦截器，正常下游终止也释放旧身份", async () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../../manifest.json", import.meta.url), "utf8"),
    ) as { loading_order: number; display_name: string };
    const { adapter, bridge, handlers, stopGeneration } = macroBridge();
    await handlers.get("started")!("normal", {}, false);
    handlers.get("after_commands")!("normal", {}, false);
    const sending = handlers.get("message_sent")!(2);
    stopGeneration();
    const next = handlers.get("started")!("normal", {}, false);
    await sending;
    const laterInterceptor = vi.fn((abort: (immediately: boolean) => void) => abort(true));
    const registry = [
      { loading_order: 10, display_name: "ImageGeneration", intercept: vi.fn() },
      { loading_order: 10, display_name: "LittleWhiteBox", intercept: laterInterceptor },
      {
        ...manifest,
        intercept: (abort: (immediately: boolean) => void) =>
          adapter.interceptGeneration(abort, "normal"),
      },
      { loading_order: 100, display_name: "Vector", intercept: vi.fn() },
    ].sort(
      (a, b) => a.loading_order - b.loading_order || a.display_name.localeCompare(b.display_name),
    );
    let immediate = false;
    const abort = vi.fn((value: boolean) => {
      immediate = value;
    });
    for (const extension of registry) {
      extension.intercept(abort);
      if (immediate) {
        break;
      }
    }
    expect(abort).toHaveBeenCalledWith(true);
    expect(laterInterceptor).not.toHaveBeenCalled();
    handlers.get("ended")!();
    await next;
    expect(bridge.onGenerationStarted).toHaveBeenLastCalledWith(
      "normal",
      { continuation: false, generation: adapter.getGenerationState().generation },
      false,
    );

    handlers.get("after_commands")!("normal", {}, false);
    await handlers.get("message_sent")!(3);
    immediate = false;
    for (const extension of registry) {
      extension.intercept(abort);
      if (immediate) {
        break;
      }
    }
    expect(laterInterceptor).toHaveBeenCalledOnce();
    // ST's unblock path emits ENDED after a downstream interceptor aborts.
    handlers.get("ended")!();
    await handlers.get("started")!("regenerate", {}, false);
    expect(bridge.onGenerationStarted).toHaveBeenLastCalledWith(
      "regenerate",
      { continuation: false, generation: adapter.getGenerationState().generation },
      false,
    );
  });

  it("等待期间dryRun不停止或取消真实召回", async () => {
    const { adapter, handlers, stopGeneration, release } = macroBridge();
    await handlers.get("started")!("normal", {}, false);
    handlers.get("after_commands")!("normal", {}, false);
    const sent = handlers.get("message_sent")!(2);
    await handlers.get("started")!("normal", {}, true);
    expect(stopGeneration).not.toHaveBeenCalled();
    release();
    await sent;
    const abort = vi.fn();
    adapter.interceptGeneration(abort, "normal");
    expect(abort).not.toHaveBeenCalled();
  });

  it("quiet与impersonate的无归属结束事件不会撤销仍在等待的正常宏批次", async () => {
    for (const excluded of ["quiet", "impersonate"]) {
      const { adapter, bridge, handlers, release } = macroBridge();
      await handlers.get("started")!("normal", {}, false);
      handlers.get("after_commands")!("normal", {}, false);
      const sending = handlers.get("message_sent")!(2);
      await handlers.get("started")!(excluded, {}, false);
      await handlers.get("after_commands")!(excluded, {}, false);
      handlers.get("data")!({}, false);
      handlers.get("ended")!();
      expect(bridge.onGenerationFinished).not.toHaveBeenCalled();
      release();
      await sending;
      const abort = vi.fn();
      adapter.interceptGeneration(abort, "normal");
      expect(abort).not.toHaveBeenCalled();
    }
  });

  it("真实发送开始后插入完整dryRun仍把MESSAGE_SENT交给召回等待", async () => {
    const { adapter, bridge, handlers, stopGeneration, release } = macroBridge();
    await handlers.get("started")!("normal", {}, false);
    handlers.get("after_commands")!("normal", {}, false);
    await handlers.get("started")!("normal", {}, true);
    handlers.get("after_commands")!("normal", {}, true);
    handlers.get("data")!({}, true);
    expect(bridge.onGenerationFinished).toHaveBeenCalledWith(true);
    const sent = handlers.get("message_sent")!(2);
    expect(bridge.onMessageEvent).toHaveBeenCalledWith(
      "message_sent",
      2,
      adapter.getGenerationState().generation,
    );
    expect(stopGeneration).not.toHaveBeenCalled();
    release();
    await sent;
    const abort = vi.fn();
    adapter.interceptGeneration(abort, "normal");
    expect(abort).not.toHaveBeenCalled();
  });

  it("普通空输入生成结束后不接受孤立MESSAGE_SENT，dry结束不清真实发送资格", async () => {
    const { adapter, bridge, handlers } = macroBridge();
    await handlers.get("started")!("normal", {}, false);
    handlers.get("after_commands")!("normal", {}, false);
    handlers.get("ended")!();
    handlers.get("message_sent")!(2);
    expect(bridge.onGenerationFinished).toHaveBeenCalledWith(
      false,
      adapter.getGenerationState().generation,
    );
    expect(bridge.onMessageEvent).not.toHaveBeenCalled();
  });

  it("召回结束到拦截器之间切聊仍终止旧发送，STOP先发ENDED也保留归属", async () => {
    const { adapter, handlers, release } = macroBridge();
    await handlers.get("started")!("normal", {}, false);
    handlers.get("after_commands")!("normal", {}, false);
    const sent = handlers.get("message_sent")!(2);
    release();
    await sent;
    handlers.get("chat_id_changed")!("other");
    const abort = vi.fn();
    adapter.interceptGeneration(abort, "normal");
    expect(abort).toHaveBeenCalledWith(true);
    await handlers.get("started")!("normal", {}, false);
  });

  it("没有宏等待仍携带生成身份，递归复用且结束后保留迟到回复的归属", async () => {
    const { adapter, bridge, handlers } = macroBridge();
    bridge.shouldAwaitMacros = () => false;
    vi.mocked(bridge.onMessageEvent).mockReturnValue(undefined);
    await handlers.get("started")!("normal", {}, false);
    const first = adapter.getGenerationState().generation!;
    handlers.get("after_commands")!("normal", {}, false);
    handlers.get("message_sent")!(2);
    handlers.get("message_sent")!(2);
    expect(bridge.onMessageEvent).toHaveBeenCalledExactlyOnceWith("message_sent", 2, first);
    adapter.interceptGeneration(vi.fn(), "normal");
    await handlers.get("started")!("normal", {}, false);
    expect(adapter.getGenerationState().generation).toBe(first);
    handlers.get("after_commands")!("normal", {}, false);
    adapter.interceptGeneration(vi.fn(), "normal");
    handlers.get("ended")!();
    handlers.get("ended")!();
    handlers.get("message_received")!(3, "normal");
    expect(bridge.onGenerationEnded).toHaveBeenCalledExactlyOnceWith(first);
    expect(bridge.onMessageEvent).toHaveBeenLastCalledWith("message_received", 3, first);
    expect(adapter.getGenerationState()).toMatchObject({ phase: "ended", prompt: "idle" });
    await handlers.get("started")!("regenerate", {}, false);
    expect(adapter.getGenerationState().generation).not.toBe(first);
  });

  it("收到输入但尚未经过提示词拦截器时，新生成分配新身份", async () => {
    const { adapter, bridge, handlers } = macroBridge();
    bridge.shouldAwaitMacros = () => false;
    vi.mocked(bridge.onMessageEvent).mockReturnValue(undefined);
    await handlers.get("started")!("normal", {}, false);
    const first = adapter.getGenerationState().generation;
    handlers.get("after_commands")!("normal", {}, false);
    handlers.get("message_sent")!(2);
    await handlers.get("started")!("regenerate", {}, false);
    expect(adapter.getGenerationState().generation).not.toBe(first);
    expect(bridge.onGenerationStarted).toHaveBeenLastCalledWith(
      "regenerate",
      {
        continuation: false,
        generation: adapter.getGenerationState().generation,
      },
      false,
    );
  });

  it("取消旧等待后迟到的求值和 abort 不能改变新生成，结束时移除信号监听", async () => {
    const { adapter, bridge, handlers } = macroBridge();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const firstSignal = new AbortController();
    const secondSignal = new AbortController();
    const removeFirst = vi.spyOn(firstSignal.signal, "removeEventListener");
    const removeSecond = vi.spyOn(secondSignal.signal, "removeEventListener");
    bridge.onGenerationStopped = vi.fn();
    vi.mocked(bridge.onMessageEvent)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    await handlers.get("started")!("normal", { signal: firstSignal.signal }, false);
    handlers.get("after_commands")!("normal", {}, false);
    const old = handlers.get("message_sent")!(2);
    handlers.get("stopped")!();
    adapter.interceptGeneration(vi.fn(), "normal");
    await handlers.get("started")!("normal", { signal: secondSignal.signal }, false);
    const current = adapter.getGenerationState().generation;
    handlers.get("after_commands")!("normal", {}, false);
    const active = handlers.get("message_sent")!(3);
    first.resolve();
    await old;
    firstSignal.abort();
    expect(adapter.getGenerationState()).toMatchObject({
      generation: current,
      prompt: "preparing",
    });
    expect(bridge.onGenerationStopped).toHaveBeenCalledTimes(1);
    expect(removeFirst).toHaveBeenCalledWith("abort", expect.any(Function));
    second.resolve();
    await active;
    adapter.interceptGeneration(vi.fn(), "normal");
    handlers.get("ended")!();
    secondSignal.abort();
    expect(removeSecond).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(bridge.onGenerationStopped).toHaveBeenCalledTimes(1);
  });

  it("等待旧拦截器期间 A→B→A 会使排队的 STARTED 失效", async () => {
    const { adapter, context, bridge, handlers } = macroBridge();
    await handlers.get("started")!("normal", {}, false);
    const first = adapter.getGenerationState().generation;
    handlers.get("after_commands")!("normal", {}, false);
    const old = handlers.get("message_sent")!(2);
    const queued = handlers.get("started")!("normal", {}, false);
    const rejected = expect(queued).rejects.toMatchObject({ name: "AbortError" });
    context.chatId = "B";
    handlers.get("chat_id_changed")!();
    context.chatId = "story";
    handlers.get("chat_id_changed")!();
    adapter.interceptGeneration(vi.fn(), "normal");
    await rejected;
    await old;
    expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(1);
    expect(adapter.getGenerationState().generation).toBeUndefined();
    await handlers.get("started")!("normal", {}, false);
    expect(adapter.getGenerationState().generation).not.toBe(first);
    expect(adapter.getGenerationState().generation?.chatIdentity).toBe("char:3:story");
  });

  it("多个 STARTED 等待同一取消门禁时只发布最新请求", async () => {
    const { adapter, bridge, handlers } = macroBridge();
    await handlers.get("started")!("normal", {}, false);
    handlers.get("after_commands")!("normal", {}, false);
    const old = handlers.get("message_sent")!(2);
    const superseded = handlers.get("started")!("normal", {}, false);
    const rejected = expect(superseded).rejects.toMatchObject({ name: "AbortError" });
    const latest = handlers.get("started")!("regenerate", {}, false);
    adapter.interceptGeneration(vi.fn(), "normal");
    await Promise.all([old, rejected, latest]);
    expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(2);
    expect(bridge.onGenerationStarted).toHaveBeenLastCalledWith(
      "regenerate",
      {
        continuation: false,
        generation: adapter.getGenerationState().generation,
      },
      false,
    );
  });

  it("被新请求替换的 native Generate 在 STARTED 拒绝后不会执行命令或拦截器", async () => {
    const { adapter, bridge, handlers } = macroBridge();
    await handlers.get("started")!("normal", {}, false);
    handlers.get("after_commands")!("normal", {}, false);
    const old = handlers.get("message_sent")!(2);
    const commands = vi.fn();
    const interceptor = vi.fn();
    const nativeGenerate = async (type: string) => {
      await handlers.get("started")!(type, {}, false);
      commands(type);
      await handlers.get("after_commands")!(type, {}, false);
      interceptor(type);
      adapter.interceptGeneration(vi.fn(), type);
    };
    const obsolete = nativeGenerate("normal");
    const rejected = expect(obsolete).rejects.toMatchObject({ name: "AbortError" });
    const latest = nativeGenerate("regenerate");
    adapter.interceptGeneration(vi.fn(), "normal");
    await Promise.all([old, rejected, latest]);
    expect(commands).toHaveBeenCalledExactlyOnceWith("regenerate");
    expect(interceptor).toHaveBeenCalledExactlyOnceWith("regenerate");
    expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(2);
  });

  it.each(["regenerate", "continue", "normal"])(
    "群聊 %s 外层委托不拥有回复，成员按原始群聊操作准备宏且不会等待外层拦截器",
    async (type) => {
      const { adapter, context, bridge, handlers, release, stopGeneration } = macroBridge();
      context.groupId = "group-1";
      context.characterId = undefined;
      bridge.shouldAwaitMacros = () => type !== "normal";
      bridge.onGenerationAfterCommands = vi.fn(async () => {});
      bridge.onGroupStarted = vi.fn();
      bridge.onGroupEnded = vi.fn();
      await handlers.get("started")!(type, {}, false);
      await handlers.get("after_commands")!(type, {}, false);
      expect(bridge.onGenerationStarted).not.toHaveBeenCalled();
      expect(bridge.onGenerationAfterCommands).not.toHaveBeenCalled();
      expect(adapter.getGenerationState()).toMatchObject({ phase: "idle", prompt: "idle" });

      handlers.get("group_started")!({ selected_group: "group-1", type });
      const memberType = type === "regenerate" ? "normal" : type;
      for (let member = 0; member < 2; member++) {
        await handlers.get("started")!(memberType, { automatic_trigger: false }, false);
        const generation = adapter.getGenerationState().generation;
        expect(bridge.onGenerationStarted).toHaveBeenLastCalledWith(
          type,
          { automatic_trigger: false, continuation: false, generation },
          false,
        );
        await handlers.get("after_commands")!(memberType, { automatic_trigger: false }, false);
        expect(bridge.onGenerationAfterCommands).toHaveBeenLastCalledWith(
          type,
          { automatic_trigger: false, generation },
          false,
        );
        // 手动普通发送的第一名成员才会发送用户输入；重生成、续写均无 MESSAGE_SENT。
        if (type === "normal" && member === 0) {
          const sent = handlers.get("message_sent")!(2);
          release();
          await sent;
          expect(bridge.onMessageEvent).toHaveBeenCalledWith("message_sent", 2, generation);
        }
        const abort = vi.fn();
        adapter.interceptGeneration(abort, memberType);
        expect(abort).not.toHaveBeenCalled();
        handlers.get("data")!({}, false);
        handlers.get("message_received")!(3 + member, "normal");
        handlers.get("ended")!();
        expect(bridge.onGenerationEnded).toHaveBeenLastCalledWith(generation);
      }
      handlers.get("group_finished")!({ selected_group: "group-1", type });
      expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(2);
      expect(bridge.onGenerationEnded).toHaveBeenCalledTimes(2);
      expect(bridge.onGroupStarted).toHaveBeenCalledOnce();
      expect(bridge.onGroupEnded).toHaveBeenCalledOnce();
      expect(stopGeneration).not.toHaveBeenCalled();
      await handlers.get("started")!(type, {}, false);
      await handlers.get("after_commands")!(type, {}, false);
      expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(2);
    },
  );

  it("宏已完成但旧提示词尚未放行时，新 STARTED 仍等待旧拦截器取消退出", async () => {
    const { adapter, bridge, handlers, release } = macroBridge();
    await handlers.get("started")!("normal", {}, false);
    handlers.get("after_commands")!("normal", {}, false);
    const old = handlers.get("message_sent")!(2);
    release();
    await old;
    expect(adapter.getGenerationState().prompt).toBe("ready");
    const next = handlers.get("started")!("regenerate", {}, false);
    expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(1);
    const abort = vi.fn();
    adapter.interceptGeneration(abort, "normal");
    expect(abort).toHaveBeenCalledWith(true);
    await next;
    expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(2);
  });

  it("宏等待 Promise 拒绝后释放门禁，下一次生成无需等待不会到达的旧拦截器", async () => {
    const { adapter, bridge, handlers } = macroBridge();
    const failure = Promise.withResolvers<void>();
    vi.mocked(bridge.onMessageEvent).mockReturnValueOnce(failure.promise);
    await handlers.get("started")!("normal", {}, false);
    const original = adapter.getGenerationState().generation;
    handlers.get("after_commands")!("normal", {}, false);
    const rejected = expect(handlers.get("message_sent")!(2)).rejects.toThrow("准备失败");
    failure.reject(new Error("准备失败"));
    await rejected;
    expect(adapter.getGenerationState()).toMatchObject({ phase: "stopped", prompt: "idle" });
    await handlers.get("started")!("normal", {}, false);
    expect(adapter.getGenerationState().generation).not.toBe(original);
  });

  it("排除类型与开场消息不会获得前台回复身份", async () => {
    const { adapter, bridge, handlers } = macroBridge();
    await handlers.get("started")!("normal", {}, false);
    const generation = adapter.getGenerationState().generation;
    for (const type of ["quiet", "impersonate"] as const) {
      await handlers.get("started")!(type, {}, false);
      handlers.get("after_commands")!(type, {}, false);
      handlers.get("message_received")!(2, type);
    }
    handlers.get("message_received")!(2, "first_message");
    expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(1);
    expect(bridge.onMessageEvent).not.toHaveBeenCalled();
    expect(adapter.getGenerationState().generation).toBe(generation);
  });

  it("缺 eventSource / eventTypes（异常 ST 环境）时静默跳过注册", () => {
    const { adapter } = stableAdapter({ eventSource: undefined });
    expect(() =>
      adapter.registerEventBridge({ onChatChanged: vi.fn(), onMessageEvent: vi.fn() }),
    ).not.toThrow();
  });
});

describe("StChatAdapter.getPromptNames（Agent 预设占位符名字，ticket 17）", () => {
  it("单角色：user = name1，char = name2", () => {
    const { adapter } = stableAdapter({ name1: "小明", name2: "爱丽丝" });
    expect(adapter.getPromptNames()).toEqual({ user: "小明", char: "爱丽丝" });
  });

  it("群聊：char 展开为群名（与 ST 内建 {{char}} 的「当前角色名」语义不同）", () => {
    const { adapter } = stableAdapter({
      name1: "小明",
      name2: "爱丽丝",
      groupId: "g1",
      groups: [{ id: "g1", name: "夜谈组" }],
    });
    expect(adapter.getPromptNames()).toEqual({ user: "小明", char: "夜谈组" });
  });

  it("群聊找不到群名 / 缺名字：对应字段为空串", () => {
    const { adapter } = stableAdapter({ groupId: "g1", groups: [{ id: "g2", name: "别的组" }] });
    expect(adapter.getPromptNames()).toEqual({ user: "", char: "" });
    expect(stableAdapter({ groupId: "g1" }).adapter.getPromptNames()).toEqual({
      user: "",
      char: "",
    });
  });
});

describe("StChatAdapter.getPromptSnapshot（消息编排占位符卡片，{{char_card}}/{{user_card}}）", () => {
  it("单角色：charCard = 当前角色卡 description（characterId 为数组下标，角色卡无 id），userCard = Persona 描述", () => {
    const { adapter } = stableAdapter({
      name1: "小明",
      name2: "爱丽丝",
      characterId: 0,
      characters: [{ avatar: "ailice.png", name: "爱丽丝", description: "见习魔女。" }],
      powerUserSettings: { persona_description: "我是旅行商人。" },
    });
    expect(adapter.getPromptSnapshot()).toMatchObject({
      names: { user: "小明", char: "爱丽丝" },
      charCard: "见习魔女。",
      userCard: "我是旅行商人。",
    });
  });

  it("群聊：charCard = 群成员角色卡「名字：描述」逐条拼接（members 为 avatar 文件名，与 ST validateGroup 同判）", () => {
    const { adapter } = stableAdapter({
      groupId: "g1",
      groups: [{ id: "g1", name: "夜谈组", members: ["ailice.png", "yunjin.png"] }],
      characters: [
        { avatar: "ailice.png", name: "爱丽丝", description: "见习魔女。" },
        { avatar: "road.png", name: "路人", description: "" },
        { avatar: "yunjin.png", name: "云烬", description: "上古神族后裔。" },
      ],
    });
    expect(adapter.getPromptSnapshot().charCard).toBe("爱丽丝：见习魔女。\n\n云烬：上古神族后裔。");
  });

  it("查不到角色卡 / 无 Persona / 群成员无描述：对应字段为空串（不留占位符原文）", () => {
    const { adapter } = stableAdapter({
      characterId: 9,
      characters: [{ avatar: "ailice.png", name: "爱丽丝", description: "见习魔女。" }],
    });
    const snapshot = adapter.getPromptSnapshot();
    expect(snapshot.charCard).toBe("");
    expect(snapshot.userCard).toBe("");
    // 群聊无成员卡描述 → 空串
    const group = stableAdapter({
      groupId: "g1",
      groups: [{ id: "g1", name: "夜谈组", members: ["road.png"] }],
      characters: [{ avatar: "road.png", name: "路人", description: "" }],
    });
    expect(group.adapter.getPromptSnapshot().charCard).toBe("");
  });

  it("快照字段缺省为空串：worldbookText / msgText 由宿主按块/扫描填充", () => {
    const { adapter } = stableAdapter();
    expect(adapter.getPromptSnapshot().worldbookText).toBe("");
    expect(adapter.getPromptSnapshot().msgText).toBe("");
  });
});

describe("StChatAdapter.scrollToFloor（楼层跳转）", () => {
  it("越界楼层（含空对话/负数）→ out-of-range 带 chatLength", () => {
    const { adapter } = stableAdapter({ chat: [{}, {}, {}] });
    expect(adapter.scrollToFloor(3)).toEqual({ kind: "out-of-range", chatLength: 3 });
    expect(adapter.scrollToFloor(-1)).toEqual({ kind: "out-of-range", chatLength: 3 });

    const { adapter: empty } = stableAdapter({ chat: [] });
    expect(empty.scrollToFloor(0)).toEqual({ kind: "out-of-range", chatLength: 0 });
  });

  it("范围内楼层：非浏览器环境不触碰 DOM，返回 not-loaded", () => {
    const { adapter } = stableAdapter({ chat: [{}, {}, {}] });
    expect(adapter.scrollToFloor(1)).toEqual({ kind: "not-loaded" });
  });

  it("无 chat 数组时按空对话处理", () => {
    const { adapter } = stableAdapter({ chat: undefined });
    expect(adapter.scrollToFloor(0)).toEqual({ kind: "out-of-range", chatLength: 0 });
  });
});

describe("StChatAdapter.getMessageAt（楼层消息读取，ticket 11）", () => {
  it("映射 ST 消息 mes/name/is_user → content/name/isUser（含用户消息）", () => {
    const { adapter } = stableAdapter({
      chat: [
        { mes: "你好", name: "User", is_user: true },
        { mes: "你好呀，今天过得怎么样？", name: "爱丽丝", is_user: false },
      ],
    });
    expect(adapter.getMessageAt(0)).toEqual({
      floor: 0,
      content: "你好",
      name: "User",
      isUser: true,
      options: { needCleaning: false },
    });
    expect(adapter.getMessageAt(1)).toEqual({
      floor: 1,
      content: "你好呀，今天过得怎么样？",
      name: "爱丽丝",
      isUser: false,
      options: { needCleaning: true },
    });
  });

  it("酒馆隐藏的模型回复仍需清洗，隐藏的用户输入保持原文", () => {
    const extra = { api: "openai", model: "test" };
    const { adapter } = stableAdapter({
      chat: [
        { mes: "历史回复", is_user: false, is_system: true, extra },
        { mes: "用户输入", is_user: true, is_system: true, extra },
      ],
    });
    expect(adapter.getMessageAt(0)?.options?.needCleaning).toBe(true);
    expect(adapter.getMessageAt(1)?.options?.needCleaning).toBe(false);
  });

  it("系统消息标记为不清洗", () => {
    const { adapter } = stableAdapter({
      chat: [{ mes: "系统提示", name: "System", is_system: true }],
    });
    expect(adapter.getMessageAt(0)?.options).toEqual({ needCleaning: false });
  });

  it("楼层越界 / 负楼层 / 非整数 → undefined", () => {
    const { adapter } = stableAdapter({ chat: [{ mes: "hi" }] });
    expect(adapter.getMessageAt(1)).toBeUndefined();
    expect(adapter.getMessageAt(-1)).toBeUndefined();
    expect(adapter.getMessageAt(0.5)).toBeUndefined();
  });

  it("chat 缺失 / 非数组 / 消息缺 mes 正文 → undefined（不抛错）", () => {
    const { adapter: noChat } = stableAdapter({ chat: undefined });
    expect(noChat.getMessageAt(0)).toBeUndefined();

    const { adapter: empty } = stableAdapter({ chat: [] });
    expect(empty.getMessageAt(0)).toBeUndefined();

    const { adapter: noMes } = stableAdapter({ chat: [{ name: "x" }, null, "text"] });
    expect(noMes.getMessageAt(0)).toBeUndefined();
    expect(noMes.getMessageAt(1)).toBeUndefined();
    expect(noMes.getMessageAt(2)).toBeUndefined();
  });
});

describe("StChatAdapter 填表任务消息来源（chatMessageCount / messagesInRange，ticket 13）", () => {
  it("chatMessageCount：消息数组长度；chat 缺失/非数组按 0", () => {
    const { adapter } = stableAdapter({ chat: [{}, {}, {}] });
    expect(adapter.chatMessageCount()).toBe(3);
    expect(stableAdapter({ chat: undefined }).adapter.chatMessageCount()).toBe(0);
    expect(
      stableAdapter({ chat: "nope" as unknown as readonly unknown[] }).adapter.chatMessageCount(),
    ).toBe(0);
  });

  it("chatId：ST chatId 原样返回；未保存对话（空串/缺失）为 undefined", () => {
    expect(stableAdapter().adapter.chatId()).toBe("story");
    expect(stableAdapter({ chatId: undefined }).adapter.chatId()).toBeUndefined();
    expect(stableAdapter({ chatId: "" }).adapter.chatId()).toBeUndefined();
  });

  it("messagesInRange：闭区间楼层升序映射（floor/content/name/清洗标记），越界楼层跳过，缺正文跳过", () => {
    const { adapter } = stableAdapter({
      chat: [
        { mes: "消息 0", name: "User", is_user: true },
        { mes: "[reg] 原始 **标记**", name: "爱丽丝", is_user: false },
        { name: "无正文" },
        { mes: "消息 3" },
      ],
    });
    expect(adapter.messagesInRange(0, 3)).toEqual([
      {
        floor: 0,
        content: "消息 0",
        name: "User",
        isUser: true,
        options: { needCleaning: false },
      },
      {
        floor: 1,
        content: "[reg] 原始 **标记**",
        name: "爱丽丝",
        isUser: false,
        options: { needCleaning: true },
      },
      { floor: 3, content: "消息 3", name: "", isUser: false, options: { needCleaning: true } },
    ]);
    // 越界楼层（chat 只有 4 条）：跳过缺失楼层
    expect(adapter.messagesInRange(2, 5)).toEqual([
      { floor: 3, content: "消息 3", name: "", isUser: false, options: { needCleaning: true } },
    ]);
    expect(stableAdapter({ chat: undefined }).adapter.messagesInRange(0, 1)).toEqual([]);
  });

  it("recentMessages：最近 count 条楼层升序；不足返回全部；空对话/非正 count 返回空", () => {
    const { adapter } = stableAdapter({
      chat: [
        { mes: "消息 0", name: "User", is_user: true },
        { mes: "消息 1", name: "爱丽丝", is_user: false },
        { mes: "消息 2", name: "User", is_user: true },
        { mes: "消息 3", name: "爱丽丝", is_user: false },
        { mes: "消息 4", name: "爱丽丝", is_user: false },
      ],
    });
    expect(adapter.recentMessages(2).map((m) => m.floor)).toEqual([3, 4]);
    expect(adapter.recentMessages(20).map((m) => m.floor)).toEqual([0, 1, 2, 3, 4]);
    expect(adapter.recentMessages(0)).toEqual([]);
    expect(stableAdapter({ chat: undefined }).adapter.recentMessages(10)).toEqual([]);
  });
});

describe("自动填表聊天适配", () => {
  it("会话覆盖与暂停随聊天元数据独立保存，切换后读取当前聊天", () => {
    const first = fakeContext({ saveMetadataDebounced: vi.fn() });
    const second = fakeContext({ chatId: "second", saveMetadataDebounced: vi.fn() });
    let current = first;
    const adapter = new StChatAdapter(() => current);
    expect(adapter.autoFillStore.read()).toEqual({ overrides: {}, pausedReason: null });
    adapter.autoFillStore.write({
      overrides: { mode: "off", delayFloors: 1 },
      pausedReason: "用户取消",
    });
    current = second;
    expect(adapter.autoFillStore.read()).toEqual({ overrides: {}, pausedReason: null });
    adapter.autoFillStore.write({ overrides: { blockSize: 4 }, pausedReason: null });
    current = first;
    expect(adapter.autoFillStore.read()).toEqual({
      overrides: { mode: "off", delayFloors: 1 },
      pausedReason: "用户取消",
    });
    expect(first.saveMetadataDebounced).toHaveBeenCalledTimes(1);
    expect(second.saveMetadataDebounced).toHaveBeenCalledTimes(1);
  });

  it("完整生成事件接线，dry-run 不暂停，用户及系统消息不作为最新 AI 楼层", () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const { adapter } = stableAdapter({
      chat: [
        { is_user: false, mes: "欢迎" },
        { is_user: true, mes: "用户" },
        { is_user: false, is_system: true, mes: "系统" },
      ],
      eventTypes: {
        CHAT_CHANGED: "chat",
        MESSAGE_SENT: "sent",
        MESSAGE_RECEIVED: "received",
        GENERATION_STARTED: "start",
        GENERATION_ENDED: "end",
      },
      eventSource: {
        on: (name, handler) => {
          handlers.set(name, handler);
        },
      },
    });
    const bridge = {
      onChatChanged: vi.fn(),
      onMessageEvent: vi.fn(),
      onGenerationStarted: vi.fn(),
      onGenerationEnded: vi.fn(),
    };
    adapter.registerEventBridge(bridge);
    handlers.get("start")!("normal", {}, true);
    expect(bridge.onGenerationStarted).not.toHaveBeenCalled();
    handlers.get("start")!("normal", {}, false);
    handlers.get("end")!();
    expect(bridge.onGenerationStarted).toHaveBeenCalledTimes(1);
    expect(bridge.onGenerationEnded).toHaveBeenCalledTimes(1);
    expect(adapter.latestAiFloor()).toBe(0);
  });
});

describe("ST 楼层隐藏", () => {
  it("通过 ST 原生 hide 回调隐藏闭区间，支持终点为 0", async () => {
    const callback = vi.fn(async () => "");
    const { adapter } = stableAdapter({
      chat: [{ mes: "开场" }, { mes: "回复" }],
      SlashCommandParser: { commands: { hide: { callback } } },
    });
    await adapter.hideFloors("char:3:story", 0);
    expect(callback).toHaveBeenCalledExactlyOnceWith({}, "0-0");
    await adapter.hideFloors("char:3:story", 1);
    expect(callback).toHaveBeenLastCalledWith({}, "0-1");
  });

  it("切到同名聊天的另一角色时跳过隐藏", async () => {
    const callback = vi.fn(async () => "");
    const { adapter } = stableAdapter({
      characterId: 4,
      chat: [{ mes: "另一对话" }],
      SlashCommandParser: { commands: { hide: { callback } } },
    });
    await adapter.hideFloors("char:3:story", 0);
    expect(callback).not.toHaveBeenCalled();
  });

  it("保存失败和范围越界直接抛出", async () => {
    const callback = vi.fn(async () => {
      throw new Error("保存失败");
    });
    const { adapter } = stableAdapter({
      chat: [{ mes: "开场" }],
      SlashCommandParser: { commands: { hide: { callback } } },
    });
    await expect(adapter.hideFloors("char:3:story", 0)).rejects.toThrow("保存失败");
    await expect(adapter.hideFloors("char:3:story", 1)).rejects.toThrow("超出当前对话");
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("ST 未提供 hide 命令时明确报错", async () => {
    const { adapter } = stableAdapter({ chat: [{ mes: "开场" }] });
    await expect(adapter.hideFloors("char:3:story", 0)).rejects.toThrow("未提供 /hide 命令");
  });
});

describe("旧对话自动填表延迟配置", () => {
  it.each([
    [{ includeCurrent: true }, { delayFloors: 0 }],
    [{ includeCurrent: false }, { delayFloors: 1 }],
    [{ includeCurrent: true, delayFloors: 5 }, { delayFloors: 5 }],
    [{ delayFloors: 0 }, { delayFloors: 0 }],
    [{ blockSize: 4 }, { blockSize: 4 }],
  ])("迁移 %j 并在保存后清除旧开关", (overrides, expected) => {
    const context = fakeContext({
      chatMetadata: { steMemoryAutoFill: { overrides, pausedReason: null } },
    });
    const adapter = new StChatAdapter(() => context);
    const state = adapter.autoFillStore.read();
    expect(state.overrides).toEqual(expected);
    adapter.autoFillStore.write(state);
    expect(context.chatMetadata?.steMemoryAutoFill).toEqual({
      overrides: expected,
      pausedReason: null,
    });
  });
});
