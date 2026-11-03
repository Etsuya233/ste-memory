import { useEffect, useRef, useState } from "react";
import type {
  CheckpointPreview,
  CheckpointService,
  CheckpointView,
} from "../../features/checkpoints/checkpoint-service.ts";
import { Button } from "../primitives/button.tsx";
import { Input } from "../primitives/input.tsx";
import { Badge } from "../primitives/badge.tsx";
import { Field, FieldLabel } from "../primitives/field.tsx";
import { PageEmpty, PageError, StatusNotice } from "./page-state.tsx";
import { ConfirmAction } from "./confirmation.tsx";
import { PagePagination } from "./page-pagination.tsx";
import { formatCompactTime } from "./format-time.ts";
import { prefixRange, processedFloorRanges } from "../models/checkpoint-display.ts";
import type { CurrentBranchPreview } from "../../features/chat-binding/chat-space-manager.ts";

export interface CheckpointUiServices {
  readonly currentBranch?: () => CurrentBranchPreview | undefined;
  readonly service: Pick<
    CheckpointService,
    | "list"
    | "create"
    | "retry"
    | "error"
    | "canRetry"
    | "discardPending"
    | "contextKey"
    | "subscribe"
    | "preview"
    | "restore"
    | "rename"
    | "remove"
    | "applyRetention"
  >;
  readonly exportFile: (id: string, raw?: boolean) => Promise<void>;
  readonly source: () => { identity: string; lineageId: string } | undefined;
}
export function CheckpointList({
  services,
  branch = false,
  manage = false,
}: {
  services: CheckpointUiServices;
  branch?: boolean;
  manage?: boolean;
}) {
  const [points, setPoints] = useState<readonly CheckpointView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [preview, setPreview] = useState<CheckpointPreview | null>(null);
  const [currentPreview, setCurrentPreview] = useState<CurrentBranchPreview | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const operation = useRef(0);
  const reading = useRef(0);
  const contextKey = services.service.contextKey();
  useEffect(() => {
    let active = true;
    const load = () => {
      const request = ++reading.current;
      setPreview(null);
      void services.service.list(branch ? services.source() : undefined).then(
        (items) => {
          if (active && request === reading.current) {
            setPoints(items);
            setError(null);
          }
        },
        (cause: unknown) => {
          if (active && request === reading.current) {
            setError(cause instanceof Error ? cause.message : String(cause));
          }
        },
      );
    };
    setPoints(null);
    setPage(1);
    setBusy(false);
    setDeleting(null);
    setCurrentPreview(null);
    setRenaming(null);
    load();
    const off = services.service.subscribe(load);
    return () => {
      active = false;
      operation.current++;
      off();
    };
  }, [services, contextKey, branch]);
  async function run(action: () => Promise<unknown>) {
    const request = ++operation.current;
    setBusy(true);
    setError(null);
    try {
      await action();
      if (request === operation.current) {
        setPoints(await services.service.list(branch ? services.source() : undefined));
      }
    } catch (cause) {
      if (request === operation.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (request === operation.current) {
        setBusy(false);
      }
    }
  }
  const visible = points?.slice((page - 1) * 10, page * 10);
  const recommended = points?.find((point) => point.compatible)?.entry.id;
  const currentBranch = branch && services.currentBranch?.();
  return (
    <div className="ste:flex ste:w-full ste:min-w-0 ste:flex-col ste:gap-3">
      {currentBranch ? (
        <Button disabled={busy} onClick={() => setCurrentPreview(currentBranch)}>
          使用当前相容记忆
        </Button>
      ) : null}
      {error ? <PageError title="回溯操作未完成" error={error} /> : null}
      {services.service.error() ? (
        <StatusNotice variant="destructive">
          {services.service.error()}
          {services.service.canRetry() ? (
            <div className="ste:flex ste:flex-wrap ste:gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void run(() => services.service.retry())}
              >
                重试同一回溯点
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => services.service.discardPending()}
              >
                放弃待重试项，保留成功副本
              </Button>
            </div>
          ) : null}
        </StatusNotice>
      ) : null}
      {manage ? (
        <Field>
          <FieldLabel htmlFor="checkpoint-name">回溯点名称（可留空）</FieldLabel>
          <Input
            id="checkpoint-name"
            value={name}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
          <Button
            disabled={busy}
            onClick={() => void run(() => services.service.create(name.trim() || null))}
          >
            保存当前状态
          </Button>
        </Field>
      ) : null}
      {points?.length === 0 ? (
        <PageEmpty
          title="没有可用回溯点"
          description="从启用后开始积累存档。旧聊天无法补造以前的状态；没有相容点时可按表格预设新建记忆并另行填表。"
        />
      ) : null}
      {!points && !error ? <StatusNotice>正在读取回溯点…</StatusNotice> : null}
      {visible?.map((point) => (
        <div
          key={point.entry.id}
          className="ste:flex ste:min-w-0 ste:flex-col ste:gap-2 ste:rounded-lg ste:border ste:border-border ste:p-3"
        >
          <div className="ste:flex ste:flex-wrap ste:items-center ste:gap-2">
            <strong className="ste:min-w-0 ste:break-words">
              {point.entry.label ?? `${prefixRange(point.entry.prefix.length)} 对应的记忆`}
            </strong>
            <Badge variant={point.compatible ? "secondary" : "outline"}>
              {point.compatible ? (point.entry.id === recommended ? "推荐" : "相容") : "不适用"}
            </Badge>
          </div>
          <p className="ste:text-sm ste:text-muted-foreground">
            {formatCompactTime(point.entry.createdAt)} ·{" "}
            {point.entry.reason === "manual"
              ? "手动"
              : point.entry.reason === "fill"
                ? "填表"
                : "初始化"}{" "}
            ·{" "}
            {point.locations
              .map((location) => (location === "chat" ? "聊天文件" : "本机"))
              .join(" / ")}
          </p>
          <p className="ste:text-sm ste:text-muted-foreground">
            依赖 {prefixRange(point.entry.prefix.length)}；已填 {point.entry.processedFloors.length}{" "}
            层：{processedFloorRanges(point.entry.processedFloors)}。
            {point.entry.includesRevisionHistory ? "包含修订历史" : "不含此前修订历史"}。
          </p>
          {!point.compatible ? (
            <p className="ste:text-sm ste:text-muted-foreground">
              依赖范围内的消息已变化，不能恢复到当前正文。
            </p>
          ) : null}
          <div className="ste:flex ste:flex-wrap ste:gap-2">
            <Button
              size="sm"
              disabled={busy || !point.compatible}
              onClick={() =>
                void run(async () =>
                  setPreview(
                    await services.service.preview(
                      point.entry.id,
                      branch ? services.source() : undefined,
                    ),
                  ),
                )
              }
            >
              查看并恢复
            </Button>
            {manage ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setRenaming(point.entry.id);
                    setName(point.entry.label ?? "");
                  }}
                >
                  改名
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void run(() => services.exportFile(point.entry.id))}
                >
                  导出
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void run(() => services.exportFile(point.entry.id, true))}
                >
                  原始载荷
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => setDeleting(point.entry.id)}
                >
                  删除
                </Button>
              </>
            ) : null}
          </div>
        </div>
      ))}
      {points && points.length > 10 ? (
        <PagePagination
          page={page}
          pageSize={10}
          pageSizeOptions={[10]}
          totalPages={Math.ceil(points.length / 10)}
          total={points.length}
          onPageChange={setPage}
          onPageSizeChange={() => setPage(1)}
        />
      ) : null}
      <ConfirmAction
        open={currentPreview !== null}
        onOpenChange={(open) => {
          if (!open) {
            setCurrentPreview(null);
          }
        }}
        title="使用当前相容记忆？"
        description={
          currentPreview
            ? `当前记忆依赖 ${prefixRange(currentPreview.prefix.length)}，该前缀与目标聊天相容。将建立独立空间副本并保存核验，源聊天保持原值。`
            : ""
        }
        confirmLabel="使用当前记忆"
        onConfirm={async () => {
          if (!currentPreview) {
            throw new Error("请重新预览");
          }
          await currentPreview.apply();
          setCurrentPreview(null);
        }}
      />
      <ConfirmAction
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPreview(null);
          }
        }}
        title="恢复这份记忆？"
        confirmLabel="恢复记忆"
        description={
          preview ? (
            <span>
              依赖消息 {prefixRange(preview.entry.prefix.length)}，{preview.snapshot.tables.length}{" "}
              张表、{preview.snapshot.records.length} 条记录。已填{" "}
              {preview.entry.processedFloors.length} 层：
              {processedFloorRanges(preview.entry.processedFloors)}
              ；区间之间的空洞和未覆盖的保留楼层仍需填表。
              {preview.entry.includesRevisionHistory
                ? `恢复 ${preview.snapshot.history.length} 条历史修订。`
                : "该点不含此前的历史修订。"}
              将停止旧任务，替换核验后永久清理旧空间的任务、向量、助手会话及未提交提案。ST
              正文和全局设置保持当前值。
            </span>
          ) : (
            ""
          )
        }
        destructive
        onConfirm={async () => {
          if (!preview) {
            throw new Error("请重新预览");
          }
          await services.service.restore(preview, branch);
          setPreview(null);
        }}
      />
      <ConfirmAction
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeleting(null);
          }
        }}
        title="删除回溯点？"
        description="删除聊天文件和本机保留的此回溯点，当前记忆保持原值。"
        confirmLabel="删除回溯点"
        destructive
        onConfirm={async () => {
          if (deleting) {
            await services.service.remove(deleting);
            setDeleting(null);
          }
        }}
      />
      <ConfirmAction
        open={renaming !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRenaming(null);
          }
        }}
        title="修改回溯点名称"
        description={
          <Field>
            <FieldLabel htmlFor="checkpoint-rename">名称</FieldLabel>
            <Input
              id="checkpoint-rename"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
        }
        confirmLabel="保存名称"
        onConfirm={async () => {
          if (renaming) {
            await services.service.rename(renaming, name.trim() || null);
            setRenaming(null);
          }
        }}
      />
    </div>
  );
}
