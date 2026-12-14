import type { AgentEvent } from "@earendil-works/pi-agent-core";

export interface FillTurnTiming {
  /** 上轮响应结束至本轮调用模型，含上轮工具与重试等待。首轮无间隔。 */
  readonly requestGapMs: number | null;
  readonly firstTokenMs: number | null;
  readonly generationMs: number | null;
  /** 没有输出的错误响应也记录整次请求耗时。 */
  readonly requestMs: number;
  /** 取工具执行区间的并集，避免并行调用重复计时。 */
  readonly toolsMs: number;
}

const elapsed = (start: number, end: number) => Math.round((end - start) * 100) / 100;

/** 每批独立，用单调时钟测量插件实际观察到的流与工具事件。 */
export class FillAgentTiming {
  private started?: number;
  private previousEnd?: number;
  private first?: number;
  private end?: number;
  private active = new Map<string, number>();
  private toolStart = 0;
  private toolsMs = 0;
  private durations = new Map<string, number>();

  private readonly now: () => number;
  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  startRequest() {
    this.started = this.now();
    this.first = undefined;
    this.end = undefined;
    this.active.clear();
    this.toolsMs = 0;
    this.durations = new Map();
  }

  observe(event: AgentEvent) {
    if (this.started === undefined) {
      return;
    }
    switch (event.type) {
      case "message_update": {
        if (this.first !== undefined) {
          return;
        }
        const chunk = event.assistantMessageEvent;
        // 空白协议帧和仅声明文本块开始的事件不算输出。工具名也可能是首个输出。
        if (
          chunk.type === "toolcall_start" ||
          ((chunk.type === "text_delta" ||
            chunk.type === "thinking_delta" ||
            chunk.type === "toolcall_delta") &&
            chunk.delta.length > 0)
        ) {
          this.first = this.now();
        }
        break;
      }
      case "message_end":
        if (event.message.role === "assistant") {
          this.end = this.now();
        }
        break;
      case "tool_execution_start": {
        const time = this.now();
        if (!this.active.size) {
          this.toolStart = time;
        }
        this.active.set(event.toolCallId, time);
        break;
      }
      case "tool_execution_end": {
        const start = this.active.get(event.toolCallId);
        if (start === undefined) {
          return;
        }
        const time = this.now();
        this.durations.set(event.toolCallId, elapsed(start, time));
        this.active.delete(event.toolCallId);
        if (!this.active.size) {
          this.toolsMs += time - this.toolStart;
        }
        break;
      }
    }
  }

  finish() {
    if (this.started === undefined || this.end === undefined) {
      return;
    }
    const timing: FillTurnTiming = {
      requestGapMs: this.previousEnd === undefined ? null : elapsed(this.previousEnd, this.started),
      firstTokenMs: this.first === undefined ? null : elapsed(this.started, this.first),
      generationMs: this.first === undefined ? null : elapsed(this.first, this.end),
      requestMs: elapsed(this.started, this.end),
      toolsMs: elapsed(0, this.toolsMs),
    };
    this.previousEnd = this.end;
    this.started = undefined;
    return { timing, toolDurations: this.durations };
  }
}
