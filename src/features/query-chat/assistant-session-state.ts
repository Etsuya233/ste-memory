import type { AssistantSession } from "./session-store.ts";
export type AssistantExecutionState = AssistantSession["status"];
export type AssistantActionBlockCode =
  "session-busy" | "committing" | "preview-required" | "empty-proposal" | "not-running";
export type AssistantActionAvailability =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: AssistantActionBlockCode; readonly message: string };

export interface AssistantSessionActions {
  readonly execution: AssistantExecutionState;
  readonly send: AssistantActionAvailability;
  readonly confirm: AssistantActionAvailability;
  readonly discard: AssistantActionAvailability;
  readonly cancel: AssistantActionAvailability;
  readonly delete: AssistantActionAvailability;
  readonly edit: AssistantActionAvailability;
}

const ALLOWED: AssistantActionAvailability = { allowed: true };

export function assistantSessionActions(session: AssistantSession): AssistantSessionActions {
  const execution = session.status;
  const busy: AssistantActionAvailability =
    execution === "idle"
      ? ALLOWED
      : execution === "committing"
        ? { allowed: false, code: "committing", message: "会话正在提交，请等待完成" }
        : { allowed: false, code: "session-busy", message: "助手正在回答，请等待完成或停止" };
  const proposal: AssistantActionAvailability = session.proposal.operations.length
    ? ALLOWED
    : { allowed: false, code: "empty-proposal", message: "没有待提交修改" };
  return {
    execution,
    send: busy,
    edit: busy,
    delete: execution === "committing" ? busy : ALLOWED,
    cancel:
      execution === "running"
        ? ALLOWED
        : { allowed: false, code: "not-running", message: "当前没有可停止的请求" },
    confirm: !busy.allowed
      ? busy
      : !session.preview?.valid || !session.previewId
        ? { allowed: false, code: "preview-required", message: "提案已变化，请重新查看变更后确认" }
        : proposal,
    discard: busy.allowed ? proposal : busy,
  };
}
export class AssistantSessionActionError extends Error {
  readonly code: AssistantActionBlockCode;
  constructor(blocked: Extract<AssistantActionAvailability, { allowed: false }>) {
    super(blocked.message);
    this.name = "AssistantSessionActionError";
    this.code = blocked.code;
  }
}
