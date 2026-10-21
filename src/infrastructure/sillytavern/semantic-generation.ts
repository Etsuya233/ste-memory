/** Prepare before character-card macros; the later interceptor provides ST's explicit abort gate. */
export interface SemanticGenerationMessage {
  readonly name: string;
  readonly mes: string;
  readonly is_user?: boolean;
  readonly is_system?: boolean;
}

interface GenerationOptions {
  readonly automatic_trigger?: boolean;
}

interface GenerationEvents {
  readonly eventSource?: {
    on(event: string, listener: (...args: unknown[]) => unknown): void;
  };
  readonly eventTypes?: Readonly<Record<string, string>>;
}

export interface SemanticGenerationPorts {
  readonly context: () => GenerationEvents;
  readonly enabled: () => boolean;
  readonly chatKey: () => string | undefined;
  readonly configurationKey: () => string;
  readonly messages: () => readonly SemanticGenerationMessage[];
  readonly pendingInput: () => string;
  readonly userName: () => string;
  readonly prepare: (
    requestId: string,
    messages: readonly SemanticGenerationMessage[],
  ) => Promise<void>;
  readonly cancel: () => void;
  readonly finish: () => void;
  readonly reportError: (message: string) => void;
}

export const SEMANTIC_GENERATION_INTERCEPTOR = "steMemorySemanticGenerationInterceptor";

/** ST still has the outgoing input in the textarea at GENERATION_AFTER_COMMANDS. */
export function semanticQueryMessages(
  messages: readonly SemanticGenerationMessage[],
  type: string | undefined,
  pendingInput: string,
  userName: string,
  automatic: boolean,
): readonly SemanticGenerationMessage[] {
  const result = messages.filter((message) => !message.is_system);
  if ((type === "regenerate" || type === "swipe") && result.at(-1)?.is_user === false) {
    result.pop();
  }
  if ((type === undefined || type === "normal") && !automatic && pendingInput.trim()) {
    result.push({ name: userName, mes: pendingInput, is_user: true });
  }
  return result;
}

export function installSemanticGeneration(
  ports: SemanticGenerationPorts,
  host: Record<string, unknown> = globalThis as Record<string, unknown>,
): void {
  const { eventSource, eventTypes } = ports.context();
  let sequence = 0;
  let selectedForRequest = false;
  let pending:
    | {
        readonly id: number;
        readonly chat: string | undefined;
        readonly config: string;
        ready: boolean;
        error?: string;
      }
    | undefined;

  const cancel = () => {
    sequence += 1;
    pending = undefined;
    ports.cancel();
  };

  if (eventSource && eventTypes?.GENERATION_AFTER_COMMANDS) {
    eventSource.on(eventTypes.GENERATION_AFTER_COMMANDS, async (rawType, rawOptions, dryRun) => {
      if (dryRun) return;
      cancel();
      selectedForRequest = ports.enabled();
      if (!selectedForRequest) return;
      const type = typeof rawType === "string" ? rawType : undefined;
      const options = (rawOptions ?? {}) as GenerationOptions;
      const state = {
        id: sequence,
        chat: ports.chatKey(),
        config: ports.configurationKey(),
        ready: false,
        error: undefined as string | undefined,
      };
      pending = state;
      try {
        await ports.prepare(
          String(state.id),
          semanticQueryMessages(
            ports.messages(),
            type,
            ports.pendingInput(),
            ports.userName(),
            options.automatic_trigger === true,
          ),
        );
        if (pending !== state) return;
        if (ports.chatKey() !== state.chat || ports.configurationKey() !== state.config) {
          state.error = "记忆检索期间聊天或配置已改变，请重新生成。";
          ports.cancel();
          return;
        }
        state.ready = true;
      } catch (error) {
        if (pending !== state) return;
        state.error = error instanceof Error ? error.message : String(error);
        ports.cancel();
      }
    });
  }

  host[SEMANTIC_GENERATION_INTERCEPTOR] = (
    _chat: unknown,
    _contextSize: unknown,
    abort: (immediately: boolean) => void,
  ) => {
    if (!ports.enabled() && !selectedForRequest) return;
    const current = pending;
    const error =
      current?.error ??
      (!current?.ready
        ? "语义记忆尚未准备，当前 SillyTavern 需要支持生成前事件。"
        : current.chat !== ports.chatKey() || current.config !== ports.configurationKey()
          ? "记忆检索期间聊天或配置已改变，请重新生成。"
          : undefined);
    if (error) {
      abort(true);
      cancel();
      ports.reportError(error);
    }
  };

  if (eventSource && eventTypes) {
    for (const name of ["CHAT_CHANGED", "GENERATION_STOPPED"]) {
      const event = eventTypes[name];
      if (event) eventSource.on(event, cancel);
    }
    if (eventTypes.GENERATION_ENDED) {
      eventSource.on(eventTypes.GENERATION_ENDED, () => {
        sequence += 1;
        pending = undefined;
        selectedForRequest = false;
        ports.finish();
      });
    }
  }
}
