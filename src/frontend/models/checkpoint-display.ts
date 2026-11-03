export function checkpointFloorLabel(floor: number): string {
  return floor === -1 ? "空聊天" : `#${floor}`;
}
export function processedFloorRanges(floors: readonly number[]): string {
  const ordered = [...new Set(floors)].sort((a, b) => a - b);
  if (!ordered.length) {
    return "无";
  }
  const ranges: string[] = [];
  let start = ordered[0]!;
  let end = start;
  for (const floor of ordered.slice(1)) {
    if (floor === end + 1) {
      end = floor;
    } else {
      ranges.push(start === end ? `#${start}` : `#${start}–#${end}`);
      start = floor;
      end = floor;
    }
  }
  ranges.push(start === end ? `#${start}` : `#${start}–#${end}`);
  return ranges.length > 12
    ? `${ranges.slice(0, 12).join("、")}，另有 ${ranges.length - 12} 段`
    : ranges.join("、");
}
