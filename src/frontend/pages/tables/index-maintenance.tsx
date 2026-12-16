import { useEffect, useState } from "react";
import type { MemoryTable } from "../../../features/memory/index.ts";
import { ConfirmAction } from "../../components/confirmation.tsx";
import { PageSection } from "../../components/page-section.tsx";
import { PageError, StatusNotice } from "../../components/page-state.tsx";
import { Button } from "../../primitives/button.tsx";
import type { TablesWorkspace } from "./tables-workspace.ts";

type Coverage = Awaited<ReturnType<TablesWorkspace["readIndexCoverage"]>>;

export function IndexMaintenance({
  workspace,
  table,
  active,
  saving,
  notice,
  onOpenQueue,
  onClear,
}: {
  workspace: TablesWorkspace;
  table: MemoryTable;
  active: boolean;
  saving: boolean;
  notice: string | null;
  onOpenQueue: () => void;
  onClear: () => void;
}) {
  const [coverage, setCoverage] = useState<Coverage>();
  const [error, setError] = useState<string>();
  const [reload, setReload] = useState(0);
  const [estimate, setEstimate] = useState<number>();
  useEffect(() => {
    if (!active) {
      setEstimate(undefined);
    }
    if (!active || saving) {
      return;
    }
    let closed = false;
    let reading = false;
    let dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 批量完成的请求合并刷新，读取期间收到的通知保留到下一轮。空闲时不轮询。
    function schedule() {
      dirty = true;
      if (!closed && !reading && !timer && !document.hidden) {
        timer = setTimeout(() => void refresh(), 1500);
      }
    }
    async function refresh() {
      timer = undefined;
      if (document.hidden) {
        return;
      }
      dirty = false;
      reading = true;
      try {
        const next = await workspace.readIndexCoverage();
        if (!closed) {
          setCoverage(next);
          setError(undefined);
        }
      } catch (cause) {
        if (!closed) {
          setCoverage(undefined);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        reading = false;
        if (dirty) {
          schedule();
        }
      }
    }
    const unsubscribe = workspace.subscribeIndexActivity(schedule);
    document.addEventListener("visibilitychange", schedule);
    void refresh();
    return () => {
      closed = true;
      clearTimeout(timer);
      unsubscribe?.();
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [workspace, active, saving, table, reload]);
  const requests = coverage && coverage.ready + coverage.pending;
  return (
    <PageSection
      title="索引维护"
      action={
        <Button variant="outline" size="sm" onClick={onOpenQueue}>
          查看队列
        </Button>
      }
      bodyClassName="ste:space-y-3"
    >
      {coverage ? (
        <div className="ste:space-y-1 ste:text-sm">
          <p>
            向量已就绪 {coverage.ready} / {coverage.vectors - coverage.empty}
          </p>
          <p className="ste:text-xs ste:text-muted-foreground">
            待建 {coverage.pending} · 空输入 {coverage.empty}
            {coverage.invalid > 0 && ` · 分组配置错误 ${coverage.invalid}`}
            {coverage.tooLong > 0 && ` · 输入超长 ${coverage.tooLong}`}
            {coverage.unavailable > 0 && " · 未配置 Embedding 连接"}
          </p>
        </div>
      ) : error ? (
        <PageError title="索引覆盖读取失败" error={error} onRetry={() => setReload((n) => n + 1)} />
      ) : (
        <p role="status" className="ste:text-sm">
          正在检查索引覆盖…
        </p>
      )}
      {notice && <StatusNotice>{notice}</StatusNotice>}
      <div className="ste:flex ste:flex-wrap ste:gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => void workspace.index("build").catch(() => {})}
        >
          补建索引
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={!active || !requests}
          onClick={() => setEstimate(requests)}
        >
          强制重算
        </Button>
        <Button variant="destructive" size="sm" onClick={onClear}>
          清除向量
        </Button>
      </div>
      <ConfirmAction
        open={estimate !== undefined}
        onOpenChange={(open) => {
          if (!open) {
            setEstimate(undefined);
          }
        }}
        title={`强制重算「${table.name}」的索引？`}
        description={`预计向 Embedding 服务发送 ${estimate ?? 0} 次请求，包含已就绪的向量。已在排队的任务会复用，实际调用可能产生费用。`}
        confirmLabel="确认重算"
        disabledReason={estimate !== requests ? "预计请求数已变化，请取消后重新确认。" : undefined}
        onConfirm={() =>
          estimate === undefined ? undefined : workspace.index("rebuild", estimate)
        }
      />
    </PageSection>
  );
}
