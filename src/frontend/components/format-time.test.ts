import { describe, expect, it } from "vitest";
import { formatCompactTime, formatRecordTime } from "./format-time.ts";

describe("记录和修订时间", () => {
  it("把 UTC 时间还原到本地日期，跨日跨年时按本地日历显示", () => {
    const afterMidnight = new Date(2027, 0, 1, 0, 1, 59).toISOString();
    const beforeMidnight = new Date(2026, 11, 31, 23, 58).toISOString();
    expect(formatRecordTime(afterMidnight)).toBe("2027-01-01 00:01");
    expect(formatRecordTime(beforeMidnight)).toBe("2026-12-31 23:58");
  });

  it("能够识别携带时区偏移的同一时刻", () => {
    expect(formatRecordTime("2026-12-12T15:58:00Z")).toBe(
      formatRecordTime("2026-12-12T23:58:00+08:00"),
    );
  });

  it("记录始终显示年份，列表只在跨年时显示年份", () => {
    const year = new Date().getFullYear();
    const thisYear = new Date(year, 4, 9, 8, 3).toISOString();
    const lastYear = new Date(year - 1, 4, 9, 8, 3).toISOString();
    expect(formatRecordTime(thisYear)).toBe(`${year}-05-09 08:03`);
    expect(formatCompactTime(thisYear)).toBe("05/09 08:03");
    expect(formatCompactTime(lastYear)).toBe(`${year - 1}/05/09 08:03`);
  });

  it("保留无法解析的原始值", () => {
    expect(formatRecordTime("未知时间")).toBe("未知时间");
    expect(formatCompactTime("未知时间")).toBe("未知时间");
  });
});
