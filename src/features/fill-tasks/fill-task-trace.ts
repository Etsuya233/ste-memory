import type { AgentEvent } from "@earendil-works/pi-agent-core";
import {
  applySegmentEvent,
  translateAgentEvent,
  type AgentSegment,
} from "../agent/agent-segments.ts";
import type { MemorySpaceId } from "../memory/index.ts";
import type { FillTask } from "./fill-task.ts";

export interface FillTaskTraceSink {
  startBatch(task: FillTask, batch: number, from: number, to: number): void;
  onEvent(runId: string, event: AgentEvent): void;
  finish(runId: string): void;
}

export interface FillTraceTurn {
  readonly turn: number;
  readonly attempt: number;
  readonly segments: readonly AgentSegment[];
  readonly error?: string;
}

export interface FillTraceBatch {
  readonly batch: number;
  readonly from: number;
  readonly to: number;
  readonly turns: readonly FillTraceTurn[];
}

export interface FillTaskTrace {
  readonly runId: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly batches: readonly FillTraceBatch[];
}

function updateTurn(turn: FillTraceTurn, event: AgentEvent): FillTraceTurn {
  if (event.type === "message_end" && event.message.role === "assistant") {
    // 非流式连接可能只发完整消息；有增量时不能再拼接一次。
    if (turn.segments.length) {
      return turn;
    }
    const segments: AgentSegment[] = [];
    for (const block of event.message.content) {
      if (block.type === "text") {
        segments.push({ kind: "text", text: block.text });
      }
      if (block.type === "thinking") {
        segments.push({ kind: "thinking", text: block.thinking });
      }
    }
    return { ...turn, segments };
  }
  if (event.type === "turn_end" && event.message.role === "assistant") {
    const { stopReason, errorMessage } = event.message;
    if (stopReason === "error" || stopReason === "aborted") {
      return {
        ...turn,
        error: errorMessage || (stopReason === "error" ? "模型请求失败" : "请求已中止"),
      };
    }
  }
  const segments = translateAgentEvent(event).reduce(applySegmentEvent, turn.segments);
  return segments === turn.segments ? turn : { ...turn, segments };
}

/** 仅保留本次聊天的实时过程，任务历史仍由运行日志提供。 */
export class FillTaskTraceStore implements FillTaskTraceSink {
  private readonly runs = new Map<string, { spaceId: MemorySpaceId; trace: FillTaskTrace }>();
  private readonly listeners = new Map<
    () => void,
    { spaceId: MemorySpaceId; runId: string } | undefined
  >();

  subscribe = (listener: () => void, viewing?: { spaceId: MemorySpaceId; runId: string }) => {
    this.listeners.set(listener, viewing);
    return () => {
      this.listeners.delete(listener);
      if (viewing) {
        this.trimFinished();
      }
    };
  };

  /** 详情页可以在第一批尚未开始时打开，也可能在后续任务完成后仍然打开。 */
  runIds(spaceId: MemorySpaceId): readonly string[] {
    const ids = new Set<string>();
    for (const [id, run] of this.runs) {
      if (run.spaceId === spaceId) {
        ids.add(id);
      }
    }
    for (const viewing of this.listeners.values()) {
      if (viewing?.spaceId === spaceId) {
        ids.add(viewing.runId);
      }
    }
    return [...ids];
  }

  get(spaceId: MemorySpaceId, runId: string) {
    const run = this.runs.get(runId);
    return run?.spaceId === spaceId ? run.trace : undefined;
  }

  private publish() {
    for (const listener of this.listeners.keys()) {
      listener();
    }
  }

  startBatch(task: FillTask, batch: number, from: number, to: number) {
    const { runId, memorySpaceId: spaceId } = task;
    const previous = this.get(spaceId, runId);
    const trace: FillTaskTrace = {
      runId,
      startedAt: previous?.startedAt ?? Date.now(),
      batches: [...(previous?.batches ?? []), { batch, from, to, turns: [] }],
    };
    this.runs.set(runId, { spaceId, trace });
    this.publish();
  }

  onEvent(runId: string, event: AgentEvent) {
    const run = this.runs.get(runId);
    const batch = run?.trace.batches.at(-1);
    if (!run || run.trace.finishedAt !== undefined || !batch) {
      return;
    }
    const last = batch.turns.at(-1);
    let turns: readonly FillTraceTurn[];
    if (event.type === "turn_start") {
      // Pi 每次重发都会开始一个 turn，界面把同一请求的尝试归到同一轮。
      const next =
        last?.error !== undefined
          ? { turn: last.turn, attempt: last.attempt + 1 }
          : { turn: (last?.turn ?? 0) + 1, attempt: 1 };
      turns = [...batch.turns, { ...next, segments: [] }];
    } else {
      if (!last) {
        return;
      }
      const updated = updateTurn(last, event);
      if (updated === last) {
        return;
      }
      turns = batch.turns.with(-1, updated);
    }
    run.trace = { ...run.trace, batches: run.trace.batches.with(-1, { ...batch, turns }) };
    this.publish();
  }

  finish(runId: string) {
    const run = this.runs.get(runId);
    if (!run) {
      return;
    }
    run.trace = { ...run.trace, finishedAt: Date.now() };
    this.trimFinished();
    this.publish();
  }

  private trimFinished() {
    // 允许队列自动前进时仍查看刚结束的任务，避免累积整段聊天的所有工具结果。
    const finished = [...this.runs.values()].filter(({ trace }) => trace.finishedAt !== undefined);
    for (const { spaceId, trace } of finished.slice(0, -3)) {
      const open = [...this.listeners.values()].some(
        (viewing) => viewing?.spaceId === spaceId && viewing.runId === trace.runId,
      );
      if (!open) {
        this.runs.delete(trace.runId);
      }
    }
  }

  clear() {
    this.runs.clear();
    this.publish();
  }
}
