/**
 * 体积单位自动换算（1024 进制，备份面板统计用）。
 * 结果与小数位分离，方便 UI 把数字与单位分色显示。
 */
export interface FormattedBytes {
  value: string;
  unit: "B" | "KB" | "MB" | "GB";
  text: string;
}

export function formatBytes(bytes: number, digits = 1): FormattedBytes {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return { value: "0", unit: "B", text: "0 B" };
  }
  const units: FormattedBytes["unit"][] = ["B", "KB", "MB", "GB"];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  const unit = units[i];
  const value = unit === "B" ? String(Math.round(n)) : n.toFixed(digits);
  return { value, unit, text: `${value} ${unit}` };
}

/** 带"约"前缀的展示文本（统计为估算值时用） */
export function formatBytesApprox(bytes: number, digits = 1): string {
  return `约 ${formatBytes(bytes, digits).text}`;
}
