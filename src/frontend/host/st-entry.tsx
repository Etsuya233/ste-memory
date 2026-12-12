import { createPortal } from "react-dom";
import { type KeyboardEvent, useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { AssistantContext } from "../../features/query-chat/session-store.ts";
import type { EntryPlacement } from "../../features/settings/plugin-settings.ts";
import type { SteMemoryRuntime } from "../../runtime.ts";
import { ActivityBook } from "./activity-book.tsx";

interface EntryProps {
  placement: EntryPlacement;
  runtime: Pick<SteMemoryRuntime, "macro" | "tasks" | "vector" | "queryChat">;
  context: AssistantContext | null;
  open: boolean;
  onOpen: () => void;
}

function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.click();
  }
}

function useEntryActivity({ runtime, context }: EntryProps) {
  const {
    macro,
    tasks,
    vector,
    queryChat: { store },
  } = runtime;
  const preparing = useSyncExternalStore(macro.subscribe, macro.isPreparing);
  const filling = useSyncExternalStore(tasks.activity.subscribe, tasks.activity.getSpaceId);
  const indexing = useSyncExternalStore(vector.activity.subscribe, vector.activity.getSpaceId);
  const agent = useSyncExternalStore(
    useCallback((listener) => store.onStoreChange(listener), [store]),
    () =>
      context !== null &&
      store
        .getSessions()
        .some(
          (session) =>
            session.chatKey === context.chatKey &&
            session.spaceId === context.spaceId &&
            (session.status === "running" || session.status === "committing"),
        ),
  );

  // 快速宏计算不闪烁。向量队列连续切换记录时，保留同一支笔的动画。
  const [reading, setReading] = useState(false);
  useEffect(() => {
    if (!preparing) {
      setReading(false);
      return;
    }
    const timer = setTimeout(() => setReading(true), 150);
    return () => clearTimeout(timer);
  }, [preparing]);
  const scope = context && JSON.stringify([context.chatKey, context.spaceId]);
  const vectorActive = context !== null && indexing === context.spaceId;
  const [lastVectorScope, setLastVectorScope] = useState<string | null>(null);
  useEffect(() => {
    if (vectorActive || lastVectorScope !== scope) {
      setLastVectorScope(vectorActive ? scope : null);
      return;
    }
    if (!lastVectorScope) {
      return;
    }
    const timer = setTimeout(() => setLastVectorScope(null), 150);
    return () => clearTimeout(timer);
  }, [vectorActive, scope, lastVectorScope]);

  const labels = [];
  const showReading = context && preparing && reading;
  if (showReading) {
    labels.push("正在读取记忆");
  }
  if (context && filling === context.spaceId) {
    labels.push("正在填表");
  }
  if (vectorActive || (scope && lastVectorScope === scope)) {
    labels.push("正在处理向量");
  }
  if (agent) {
    labels.push("Agent 处理中");
  }
  const title = labels.length ? `记忆工作台 · ${labels.join("、")}` : "记忆工作台";
  return { title, activity: showReading ? "reading" : labels.length ? "writing" : "idle" } as const;
}

function TopEntry(props: EntryProps) {
  const { open, onOpen } = props;
  const { title, activity } = useEntryActivity(props);
  return (
    <div className="drawer" id="ste-memory-top-entry">
      <div
        className={`drawer-icon fa-solid fa-book-open fa-fw ${open ? "openIcon" : "closedIcon"}`}
        role="button"
        tabIndex={0}
        title={title}
        aria-label={`打开${title}`}
        aria-controls="ste-memory-app"
        aria-expanded={open}
        data-action="open-frontend"
        data-activity={activity}
        onClick={onOpen}
        onKeyDown={onKeyDown}
      >
        {activity !== "idle" && <ActivityBook key={activity} activity={activity} />}
      </div>
    </div>
  );
}

/** ST surfaces use the host's icons, theme and interaction styles. */
export function StEntry(props: EntryProps) {
  const { placement, open, onOpen } = props;
  const toolbar = document.getElementById("top-settings-holder");
  const wand = document.getElementById("extensionsMenu");
  if (!toolbar || !wand) {
    throw new Error("ST 入口容器尚未就绪，无法挂载记忆工作台");
  }

  return (
    <>
      {placement !== "wand" ? createPortal(<TopEntry {...props} />, toolbar) : null}
      {placement !== "top"
        ? createPortal(
            <div
              id="ste-memory-wand-entry"
              className="list-group-item flex-container flexGap5"
              role="button"
              tabIndex={0}
              title="记忆工作台"
              aria-label="打开记忆工作台"
              aria-controls="ste-memory-app"
              aria-expanded={open}
              data-action="open-frontend"
              onClick={() => {
                const button = document.getElementById("extensionsMenuButton");
                if (!button) {
                  throw new Error("ST 魔法棒按钮尚未就绪");
                }
                button.focus();
                onOpen();
              }}
              onKeyDown={onKeyDown}
            >
              <div
                className="fa-solid fa-book-open fa-fw extensionsMenuExtensionButton"
                aria-hidden="true"
              />
              <span>记忆工作台</span>
            </div>,
            wand,
          )
        : null}
    </>
  );
}
