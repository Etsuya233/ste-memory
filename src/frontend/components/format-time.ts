/** Compact local timestamp shared by list rows: 10/28 14:05, with the year when different. */
export function formatCompactTime(value: string): string {
  return formatLocalTime(value, "compact");
}

/** Keep the full local date when comparing record revisions. */
export function formatRecordTime(value: string): string {
  return formatLocalTime(value, "full");
}

function formatLocalTime(value: string, style: "compact" | "full"): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  const pad = (part: number) => String(part).padStart(2, "0");
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const timePart = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (style === "full") {
    return `${String(year).padStart(4, "0")}-${month}-${day} ${timePart}`;
  }
  const prefix = year === new Date().getFullYear() ? "" : `${year}/`;
  return `${prefix}${month}/${day} ${timePart}`;
}
