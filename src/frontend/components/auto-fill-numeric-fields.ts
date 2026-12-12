export const numericFields = {
  delayFloors: { label: "延迟填写楼层数", short: "延迟填写", unit: "层", min: 0 },
  interval: { label: "触发间隔（层）", short: "触发间隔", unit: "层", min: 1 },
  blockSize: { label: "每批楼层数", short: "每批最多", unit: "层", min: 1 },
  retries: { label: "每次请求额外重试次数", short: "每次请求重试", unit: "次", min: 0 },
  retryDelaySeconds: { label: "首次重试等待（秒）", short: "首次重试等待", unit: "秒", min: 1 },
  keepRecentFloors: { label: "隐藏时保留最近楼层数", short: "保留最近", unit: "层", min: 0 },
} as const;
export type NumericKey = keyof typeof numericFields;
