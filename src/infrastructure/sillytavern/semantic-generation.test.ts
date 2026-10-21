import { describe, expect, it, vi } from "vitest";
import {
  installSemanticGeneration,
  SEMANTIC_GENERATION_INTERCEPTOR,
  semanticQueryMessages,
} from "./semantic-generation.ts";

function harness(prepare = async (_id: string, _messages: unknown) => {}) {
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>();
  const host: Record<string, unknown> = {};
  let chat = "first";
  let config = "initial";
  let enabled = true;
  const cancel = vi.fn();
  const finish = vi.fn();
  const reportError = vi.fn();
  installSemanticGeneration(
    {
      context: () => ({
        eventSource: {
          on: (event, listener) => {
            listeners.set(event, [...(listeners.get(event) ?? []), listener]);
          },
        },
        eventTypes: {
          GENERATION_AFTER_COMMANDS: "before",
          GENERATION_ENDED: "end",
          GENERATION_STOPPED: "stop",
          CHAT_CHANGED: "chat",
        },
      }),
      enabled: () => enabled,
      chatKey: () => chat,
      configurationKey: () => config,
      messages: () => [{ name: "角色", mes: "已有回答", is_user: false }],
      pendingInput: () => "新问题",
      userName: () => "用户",
      prepare,
      cancel,
      finish,
      reportError,
    },
    host,
  );
  const guard = host[SEMANTIC_GENERATION_INTERCEPTOR] as (
    chat: unknown,
    size: unknown,
    abort: (immediately: boolean) => void,
  ) => void;
  return {
    emit: async (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) await listener(...args);
    },
    gate: () => {
      const abort = vi.fn();
      guard([], 1000, abort);
      return abort;
    },
    setChat: (value: string) => {
      chat = value;
    },
    setConfig: (value: string) => {
      config = value;
    },
    disable: () => {
      enabled = false;
    },
    cancel,
    finish,
    reportError,
  };
}

describe("semantic generation timing", () => {
  it("awaits preparation before subsequent macro evaluation and passes the abort gate", async () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    let text = "";
    const prepare = vi.fn(async () => {
      await ready;
      text = "本轮记忆";
    });
    const h = harness(prepare);
    const preparing = h.emit("before", "normal", {}, false);
    expect(text).toBe("");
    release();
    await preparing;
    expect(text).toBe("本轮记忆");
    expect(h.gate()).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledWith("1", [
      { name: "角色", mes: "已有回答", is_user: false },
      { name: "用户", mes: "新问题", is_user: true },
    ]);
  });

  it("explicitly aborts after a preparation error even when ST swallows listener errors", async () => {
    const h = harness(async () => {
      throw new Error("embedding 连接失败");
    });
    await h.emit("before", "normal", {}, false);
    expect(h.gate()).toHaveBeenCalledWith(true);
    expect(h.reportError).toHaveBeenCalledWith("embedding 连接失败");
  });

  it("does not start a query or clear the live result for dry-run", async () => {
    const prepare = vi.fn(async () => {});
    const h = harness(prepare);
    await h.emit("before", "normal", {}, false);
    await h.emit("before", "normal", {}, true);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(h.gate()).not.toHaveBeenCalled();
  });

  it("blocks changed configuration and invalidates completed generations", async () => {
    const h = harness();
    await h.emit("before", "normal", {}, false);
    h.setConfig("changed");
    expect(h.gate()).toHaveBeenCalledWith(true);
    await h.emit("before", "normal", {}, false);
    await h.emit("end");
    expect(h.finish).toHaveBeenCalledOnce();
    expect(h.gate()).toHaveBeenCalledWith(true);
    h.disable();
    expect(h.gate()).not.toHaveBeenCalled();
  });

  it("cannot publish a late preparation across chat changes", async () => {
    let release!: () => void;
    const h = harness(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const running = h.emit("before", "normal", {}, false);
    h.setChat("second");
    h.disable();
    await h.emit("chat");
    release();
    await running;
    expect(h.gate()).toHaveBeenCalledWith(true);
  });
});

it("uses the preceding context for regenerate/swipe and retains continuation text", () => {
  const messages = [
    { name: "系统", mes: "隐藏指令", is_system: true },
    { name: "用户", mes: "问题", is_user: true },
    { name: "角色", mes: "待替换回答", is_user: false },
  ];
  for (const type of ["regenerate", "swipe"]) {
    expect(semanticQueryMessages(messages, type, "草稿", "用户", false)).toEqual([messages[1]]);
  }
  expect(semanticQueryMessages(messages, "continue", "草稿", "用户", false)).toEqual(
    messages.slice(1),
  );
  expect(semanticQueryMessages(messages, "normal", "草稿", "用户", true)).toEqual(
    messages.slice(1),
  );
});
