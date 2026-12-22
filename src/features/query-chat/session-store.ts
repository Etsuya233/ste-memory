import { defaultIdFactory } from "../../common/id.ts";
import type { Agent, AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import { ProposalState } from "../agent/tools/proposal/proposal-state.ts";
import type { MemorySpaceId } from "../memory/index.ts";
import type { ProposalPreviewToolResult } from "../agent/index.ts";
import {
  assistantSessionActions,
  AssistantSessionActionError,
  type AssistantSessionActions,
} from "./assistant-session-state.ts";
export type {
  AssistantSessionActions,
  AssistantActionAvailability,
  AssistantExecutionState,
} from "./assistant-session-state.ts";
import {
  applyQueryChatEvent,
  translateAgentEvent,
  createUserMessage,
  createPendingAssistantMessage,
  type QueryChatCommitResult,
  errorMessage,
  type QueryChatMessage,
  type QueryChatEvent,
} from "./query-chat-state.ts";

export interface AssistantContext {
  readonly chatKey: string;
  readonly spaceId: MemorySpaceId;
}

export interface SavedConversation extends AssistantContext {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: readonly QueryChatMessage[];
  readonly transcript: readonly AgentMessage[];
}
export interface AssistantSession extends SavedConversation {
  readonly draft: string;
  readonly proposal: ProposalState;
  readonly conversation: { agent?: Agent };
  readonly preview?: ProposalPreviewToolResult;
  readonly previewId?: string;
  readonly status: "idle" | "running" | "committing";
}
export interface AssistantSessionRepository {
  list(context: AssistantContext): Promise<SavedConversation[]>;
  put(session: SavedConversation): Promise<void>;
  delete(id: string): Promise<void>;
  clearSpace(spaceId: MemorySpaceId): Promise<void>;
}

function openSession(saved: SavedConversation): AssistantSession {
  return { ...saved, draft: "", status: "idle", proposal: new ProposalState(), conversation: {} };
}

interface AssistantRun {
  pendingId: string;
  input: AgentMessage;
  proposal: ProposalState;
}

export class QueryChatStore {
  readonly #repository: AssistantSessionRepository;
  readonly #createId: () => string;
  readonly #listeners = new Set<() => void>();
  readonly #runs = new Map<string, AssistantRun>();
  readonly #operations = new Map<string, AbortController>();
  #sessions: readonly AssistantSession[] = [];
  #context?: AssistantContext;
  #writes: Promise<void> = Promise.resolve();
  #error: string | null = null;
  #loaded = false;
  #pending = 0;
  readonly #unsaved = new Map<string, SavedConversation | null>();
  constructor(
    repository: AssistantSessionRepository,
    createId: () => string = () => defaultIdFactory("memory"),
  ) {
    this.#repository = repository;
    this.#createId = createId;
  }

  // 仅打开当前对话的会话。切换时释放 Agent 和草稿，迟到的读取不能覆盖新对话。
  async open(context?: AssistantContext) {
    if (
      this.#loaded &&
      context?.chatKey === this.#context?.chatKey &&
      context?.spaceId === this.#context?.spaceId
    ) {
      return;
    }
    this.dispose();
    this.#context = context;
    this.#sessions = [];
    this.#loaded = false;
    this.#notify();
    if (!context) {
      return;
    }
    try {
      await this.#writes;
      const rows = await this.#repository.list(context);
      if (this.#context !== context) {
        return;
      }
      this.#sessions = rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(openSession);
      this.#loaded = true;
    } catch (error) {
      if (this.#context === context) {
        this.#error = errorMessage(error);
      }
    }
    this.#notify();
  }
  getSessionActions(id: string) {
    return assistantSessionActions(this.get(id));
  }
  async withExclusiveSession<T>(
    id: string,
    work: (session: AssistantSession, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.#operations.has(id)) {
      throw new AssistantSessionActionError({
        allowed: false,
        code: "session-busy",
        message: "会话正在执行，请等待完成或停止",
      });
    }
    const controller = new AbortController();
    this.#operations.set(id, controller);
    try {
      const result = await work(this.get(id), controller.signal);
      await this.flush();
      return result;
    } finally {
      if (this.#operations.get(id) === controller) {
        this.#operations.delete(id);
      }
    }
  }
  dispose() {
    for (const operation of this.#operations.values()) {
      operation.abort();
    }
    this.#operations.clear();
    this.#runs.clear();
    this.#context = undefined;
  }
  getSessions() {
    return this.#sessions;
  }
  isLoaded() {
    return this.#loaded;
  }
  storageError() {
    return this.#error;
  }
  hasPendingWrites() {
    return this.#pending > 0;
  }
  get(id: string): AssistantSession {
    const session = this.#sessions.find((session) => session.id === id);
    if (!session) {
      throw new Error("会话已不存在");
    }
    return session;
  }
  getRun(id: string): AssistantRun | undefined {
    return this.#runs.get(id);
  }
  create(context: AssistantContext): AssistantSession {
    if (
      !this.#loaded ||
      context.chatKey !== this.#context?.chatKey ||
      context.spaceId !== this.#context.spaceId
    ) {
      throw new Error("会话尚未加载完成");
    }
    const now = new Date().toISOString();
    const session = openSession({
      ...context,
      id: this.#createId(),
      title: "新会话",
      createdAt: now,
      updatedAt: now,
      messages: [],
      transcript: [],
    });
    this.#sessions = [session, ...this.#sessions];
    this.#persist(session);
    this.#notify();
    return session;
  }
  setDraft(id: string, text: string) {
    this.#assertAction(id, "edit");
    this.#update(id, { draft: text }, false);
  }
  rename(id: string, title: string) {
    this.#assertAction(id, "edit");
    if (!title.trim()) {
      throw new Error("会话名称不能为空");
    }
    this.#update(id, { title: title.trim() });
  }
  async delete(id: string) {
    this.#assertAction(id, "delete");
    this.#operations.get(id)?.abort();
    this.#runs.delete(id);
    this.#sessions = this.#sessions.filter((session) => session.id !== id);
    this.#unsaved.set(id, null);
    this.#enqueue(id, null);
    this.#notify();
    await this.flush();
  }
  startRun(id: string, text: string): AssistantRun {
    const session = this.get(id);
    this.#assertAction(id, "send");
    const input: AgentMessage = {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: Date.now(),
    };
    const run = {
      pendingId: this.#createId(),
      input,
      proposal: session.proposal,
    };
    this.#runs.set(id, run);
    this.#update(
      id,
      {
        status: "running",
        draft: "",
        title:
          session.messages.length || session.title !== "新会话"
            ? session.title
            : text.trim().slice(0, 30),
        preview: undefined,
        previewId: undefined,
        messages: [
          ...session.messages,
          createUserMessage(this.#createId(), text),
          createPendingAssistantMessage(run.pendingId),
        ],
      },
      false,
    );
    return run;
  }

  recordAgentEvent(id: string, pendingId: string, event: AgentEvent) {
    const run = this.#runs.get(id);
    if (!run || run.pendingId !== pendingId) {
      return;
    }
    let messages = this.get(id).messages;
    for (const translated of translateAgentEvent(event)) {
      messages = applyQueryChatEvent(messages, pendingId, translated);
    }

    if (messages !== this.get(id).messages) {
      this.#update(id, { messages }, false);
    }
  }
  /** 成功、取消和错误统一收尾；已删除会话的迟到事件没有本轮归属。 */
  finishRun(
    id: string,
    pendingId: string,
    terminal: QueryChatEvent,
    preview?: ProposalPreviewToolResult,
  ) {
    const run = this.#runs.get(id);
    if (!run || run.pendingId !== pendingId) {
      return;
    }
    this.#runs.delete(id);
    const session = this.get(id);
    const agent = session.conversation.agent;
    const messages = agent?.state.messages;
    const last = messages?.at(-1);
    if (
      last?.role === "assistant" &&
      (last.stopReason === "error" || last.stopReason === "aborted")
    ) {
      messages?.pop();
    }
    const transcript = messages?.includes(run.input)
      ? messages.slice(1)
      : [...session.transcript, run.input];

    this.#update(id, {
      status: "idle",
      messages: applyQueryChatEvent(this.get(id).messages, pendingId, terminal),
      transcript,
      preview,
      previewId: preview ? this.#createId() : undefined,
    });
  }

  /** 校验用户确认的预览身份。 */
  beginCommit(id: string, previewId: string): ProposalPreviewToolResult {
    const session = this.get(id);
    this.#assertAction(id, "confirm");
    if (session.previewId !== previewId) {
      throw new AssistantSessionActionError({
        allowed: false,
        code: "preview-required",
        message: "提案已变化，请重新查看变更后确认",
      });
    }
    this.#update(id, { status: "committing" }, false);
    return session.preview!;
  }

  /** 成功回执与清空草稿一次落盘；失败保留提案，但需要重新预览确认。 */
  finishCommit(id: string, commit: QueryChatCommitResult) {
    if (!this.#operations.has(id)) {
      return;
    }
    const session = this.get(id);
    const text =
      commit.status === "committed"
        ? "用户已确认，提案已提交。后续修改请重新查询最新记录。"
        : commit.status === "failed"
          ? `提交失败：${commit.error}`
          : commit.notice;

    this.#update(id, {
      status: "idle",
      proposal: commit.status === "committed" ? new ProposalState() : session.proposal,
      preview: undefined,
      previewId: undefined,
      messages: [
        ...session.messages,
        {
          kind: "assistant",
          id: this.#createId(),
          status: "done",
          segments: [{ kind: "text", text }],
          commit,
        },
      ],
      transcript: [...session.transcript, { role: "user", content: text, timestamp: Date.now() }],
    });
  }

  discardProposal(id: string) {
    const session = this.get(id);
    this.#assertAction(id, "discard");
    this.#update(id, {
      proposal: new ProposalState(),
      preview: undefined,
      previewId: undefined,

      transcript: [
        ...session.transcript,
        {
          role: "user",
          content: "已放弃当前全部未提交提案，之前的 mutationId 和临时 ID 已失效。",
          timestamp: Date.now(),
        },
      ],
    });
  }
  cancel(id: string) {
    if (!this.#operations.has(id)) {
      return false;
    }
    if (!this.getSessionActions(id).cancel.allowed) {
      return false;
    }
    this.#operations.get(id)?.abort();
    return this.#runs.has(id) || this.#operations.has(id);
  }
  cancelSpace(spaceId: MemorySpaceId) {
    for (const session of this.#sessions) {
      if (session.spaceId === spaceId) {
        this.#operations.get(session.id)?.abort();
      }
    }
  }
  async clearSpaceHistory(spaceId: MemorySpaceId) {
    if (
      this.#sessions.some(
        (session) => session.spaceId === spaceId && session.status === "committing",
      )
    ) {
      throw new Error("该空间的助手正在提交，请完成后重试");
    }
    const ids = this.#sessions
      .filter((session) => session.spaceId === spaceId)
      .map((session) => session.id);
    await Promise.all(ids.map((id) => this.delete(id)));
    await this.#repository.clearSpace(spaceId);
  }
  async flush() {
    await this.#writes;
    if (this.#error) {
      throw new Error(`会话保存失败：${this.#error}`);
    }
  }
  async retrySave() {
    if (!this.#loaded) {
      this.#error = null;
      await this.open(this.#context);
      return;
    }
    this.#error = null;
    for (const [id, snapshot] of this.#unsaved) {
      this.#enqueue(id, snapshot);
    }
    await this.flush();
  }
  onStoreChange(listener: () => void) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  #update(
    id: string,
    patch: Partial<
      Pick<
        AssistantSession,
        | "title"
        | "draft"
        | "messages"
        | "transcript"
        | "proposal"
        | "preview"
        | "previewId"
        | "status"
      >
    >,
    persist = true,
  ) {
    const current = this.get(id);
    const session = { ...current, ...patch, updatedAt: new Date().toISOString() };
    this.#sessions = this.#sessions.map((item) => (item.id === id ? session : item));
    if (persist) {
      this.#persist(session);
    }
    this.#notify();
  }

  #assertAction(id: string, action: Exclude<keyof AssistantSessionActions, "execution">) {
    const available = this.getSessionActions(id)[action];
    if (!available.allowed) {
      throw new AssistantSessionActionError(available);
    }
  }
  #persist(session: AssistantSession) {
    const { id, title, updatedAt, createdAt, chatKey, spaceId, messages, transcript } = session;
    // 只保存已结束的交流。重新打开后，模型也必须知道历史中的临时操作已经失效。
    const history = session.proposal.operations.length
      ? [
          ...transcript,
          {
            role: "user" as const,
            content: "会话重新打开，之前的未提交提案和临时 ID 已失效。请按需重新查询。",
            timestamp: Date.now(),
          },
        ]
      : transcript;
    const snapshot: SavedConversation = {
      id,
      title,
      createdAt,
      updatedAt,
      chatKey,
      spaceId,
      messages,
      transcript: history,
    };
    this.#unsaved.set(id, snapshot);
    this.#enqueue(id, snapshot);
  }
  #enqueue(id: string, snapshot: SavedConversation | null) {
    this.#pending++;
    this.#writes = this.#writes
      .then(async () => {
        if (snapshot === null) {
          await this.#repository.delete(id);
        } else {
          await this.#repository.put(snapshot);
        }
        if (this.#unsaved.get(id) === snapshot) {
          this.#unsaved.delete(id);
        }
      })
      .catch((cause: unknown) => {
        this.#error = errorMessage(cause);
      })
      .finally(() => {
        this.#pending--;
        this.#notify();
      });
  }
  #notify() {
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
