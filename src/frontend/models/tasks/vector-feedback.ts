import type {
  VectorSkipReason,
  VectorSubmissionResult,
  VectorTask,
} from "../../../features/vector-index/types.ts";

export interface VectorFeedback {
  id: string;
  label: string;
  message: string;
  status: "checking" | "queued" | "running" | "succeeded" | "failed" | "skipped";
}

const reasons: Record<VectorSkipReason, string> = {
  ready: "索引已就绪，无需重新生成",
  missing: "原记录或分组已移除",
  configuration: "请检查分组及来源字段",
  empty: "当前没有可向量化的内容",
  unavailable: "未配置 Embedding 连接，未发送请求",
  disabled: "索引已关闭，未发送请求",
  changed: "对话已切换，请返回原对话",
  suppressed: "已停止自动更新，请手动补建",
};

export function retryFeedback(
  item: VectorFeedback,
  result: VectorSubmissionResult,
): VectorFeedback {
  if (result.taskId) {
    return {
      ...item,
      id: result.taskId,
      status: "queued",
      message: result.reused ? "已在队列中" : "已排队",
    };
  }
  return {
    ...item,
    status: result.reason === "ready" ? "succeeded" : "skipped",
    message: result.reason ? reasons[result.reason] : "未创建任务，请检查记录和索引配置",
  };
}

// 用本次提交返回的执行 ID 跟踪，即使在两次轮询之间就完成也能从历史取到结果。
export function followRetries(
  feedback: readonly VectorFeedback[],
  items: readonly VectorTask[],
): readonly VectorFeedback[] {
  if (!feedback.length) {
    return feedback;
  }
  const byId = new Map(items.map((task) => [task.id, task]));
  const automaticRetries = new Map(
    items
      .filter((task) => task.transientAttempts && task.retryOf)
      .map((task) => [task.retryOf, task]),
  );
  return feedback.map((entry): VectorFeedback => {
    if (entry.status !== "queued" && entry.status !== "running") {
      return entry;
    }
    let task = byId.get(entry.id);
    // 自动退避会创建下一次执行。忽略不属于本次重试的其它手动操作。
    const visited = new Set<string>();
    while (task && automaticRetries.has(task.id) && !visited.has(task.id)) {
      visited.add(task.id);
      task = automaticRetries.get(task.id);
    }
    if (!task) {
      return { ...entry, status: "skipped", message: "任务已移除，请查看索引覆盖" };
    }
    entry = { ...entry, id: task.id };
    switch (task.status) {
      case "queued":
        return { ...entry, status: "queued", message: task.waitReason || "已排队" };
      case "running":
        return { ...entry, status: "running", message: "运行中" };
      case "succeeded":
        return { ...entry, status: "succeeded", message: "索引已就绪" };
      case "failed":
        return { ...entry, status: "failed", message: task.error || "执行失败" };
      case "cancelled":
        return { ...entry, status: "skipped", message: "已取消" };
      case "interrupted":
        return { ...entry, status: "skipped", message: "请求中断，请查看队列" };
      case "obsolete":
        return { ...entry, status: "skipped", message: "目标已变化，旧任务已过期" };
    }
  });
}
