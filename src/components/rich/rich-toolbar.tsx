import type { ReactNode } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/react";
import { CellSelection, selectedRect } from "@tiptap/pm/tables";
import { formatBorder, parseBorder, toHexColor, type BorderSide4, type BorderStyleName } from "../../lib/table-border";
import {
  Bold, Italic, Underline as UnderlineIcon, Strikethrough,
  Heading1, Heading2, Heading3, Paragraph,
  List, ListOrdered, Link as LinkIcon, Table as TableIcon,
  Undo2, Redo2, Eraser, ImagePlus,
} from "../../lib/phosphor-icons";
import { handleImageFiles, setBulletVariant, setOrderedVariant, type BulletVariant, type OrderedVariant } from "./RichTextEditor";

/** 列表样式备选：点列表按钮右侧的小箭头选，编号/符号直接换 */
export const ORDERED_VARIANTS: { value: OrderedVariant; label: string; hint: string }[] = [
  { value: "1", label: "1. 2. 3.", hint: "阿拉伯数字编号" },
  { value: "a", label: "a. b. c.", hint: "小写字母编号" },
  { value: "A", label: "A. B. C.", hint: "大写字母编号" },
  { value: "i", label: "i. ii. iii.", hint: "小写罗马数字" },
  { value: "I", label: "I. II. III.", hint: "大写罗马数字" },
];
export const BULLET_VARIANTS: { value: BulletVariant; label: string; hint: string }[] = [
  { value: "disc", label: "• 实心圆点", hint: "实心圆点（默认）" },
  { value: "circle", label: "◦ 空心圆点", hint: "空心圆点" },
  { value: "square", label: "▪ 方块", hint: "方块" },
];
export { setBulletVariant, setOrderedVariant };

/* ƒx：斜体 f 带钩 + 交叉的 x，跟 Word 的公式入口一致（纯积分号会被认成数学符号） */
function FormulaIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14.4 4.3c-1.9-.5-3 .4-3.3 2.2l-1.9 10.9c-.3 1.7-1.3 2.3-2.6 2.1" />
      <path d="M6.5 9.5h5.9" />
      <path d="M15.2 13.6l4.3 4.6M19.5 13.6l-4.3 4.6" />
    </svg>
  );
}
function AlignIcon({ dir, size = 15 }: { dir: "left" | "center" | "right"; size?: number }) {
  const d =
    dir === "left" ? "M4 6h16M4 12h10M4 18h13"
      : dir === "center" ? "M4 6h16M7 12h10M5.5 18h13"
        : "M4 6h16M10 12h10M7 18h13";
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.9} strokeLinecap="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

/** 富文本工具栏按钮：编辑条目窗口与 OCR 结果窗口共用同一套定义 */
export type RichToolBtn = {
  key: string;
  title: string;
  label?: string;
  icon: ReactNode | null;
  run: (e: Editor) => void;
  active?: (e: Editor) => boolean;
  disabled?: (e: Editor) => boolean;
};

const sep = (n: number): RichToolBtn => ({ key: `sep${n}`, title: "", icon: null, run: () => {} });

/** 清除格式：有选中 → 选中块；无选中 → 全文。不拆表格。 */
const clearFormat = (e: Editor) => {
  if (e.state.selection.empty) {
    e.chain().focus().selectAll().unsetAllMarks().run();
  } else {
    e.chain().focus().unsetAllMarks().run();
  }
};

/** 本地图片文件选择：落盘与粘贴/拖入走同一条处理链路 */
const insertImage = (e: Editor) => {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/png,image/jpeg,image/gif,image/webp";
  input.multiple = true;
  input.style.display = "none";
  document.body.appendChild(input);
  const cleanup = () => input.remove();
  input.onchange = () => { handleImageFiles(input.files, () => e); cleanup(); };
  input.addEventListener("cancel", cleanup);
  input.click();
};

const insertLink = (e: Editor) => {
  const prev = e.getAttributes("link");
  const url = window.prompt("输入链接地址（留空取消）", (prev.href as string) || "https://");
  if (url === null) return;
  if (!url.trim()) {
    e.chain().focus().extendMarkRange("link").unsetLink().run();
  } else {
    e.chain().focus().extendMarkRange("link").setLink({ href: url.trim() }).run();
  }
};

/** 表格工具条统一 SVG 符号（纯单色图形，语义直觉清晰，不用文字） */
function TableToolIcon({ name, size = 15 }: { name: string; size?: number }) {
  const s = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
  switch (name) {
    case "delRow":
      return (
        <svg {...s}>
          {/* 表格三行，高亮中间行 + 明显删除符号 */}
          <rect x="2.5" y="4" width="14" height="16" rx="1.5" opacity=".55" />
          <path d="M2.5 9.3h14M2.5 14.7h14" opacity=".45" />
          <rect x="2.5" y="9.3" width="14" height="5.4" fill="currentColor" fillOpacity=".24" stroke="currentColor" strokeWidth="1.6" />
          <path d="M18.2 9.4l4 5.2M22.2 9.4l-4 5.2" strokeWidth="2.1" />
        </svg>
      );
    case "delCol":
      return (
        <svg {...s}>
          {/* 表格三列，高亮中间列 + 明显删除符号 */}
          <rect x="4" y="2.5" width="16" height="14" rx="1.5" opacity=".55" />
          <path d="M9.3 2.5v14M14.7 2.5v14" opacity=".45" />
          <rect x="9.3" y="2.5" width="5.4" height="14" fill="currentColor" fillOpacity=".24" stroke="currentColor" strokeWidth="1.6" />
          <path d="M9.4 18.4l5.2 3.8M14.6 18.4l-5.2 3.8" strokeWidth="2.1" />
        </svg>
      );
    case "merge":
      return (
        <svg {...s}>
          {/* 左右两格虚线合并缝 + 两枚向内合拢的实心感箭头 */}
          <rect x="2.5" y="5" width="19" height="14" rx="2" />
          <path d="M12 5.5v13" strokeDasharray="2.2 2.4" opacity=".45" strokeWidth="1.3" />
          <path d="M5.5 12h4.2M7.8 9.6l2.4 2.4-2.4 2.4" strokeWidth="1.8" />
          <path d="M18.5 12h-4.2M16.2 9.6l-2.4 2.4 2.4 2.4" strokeWidth="1.8" />
        </svg>
      );
    case "split":
      return (
        <svg {...s}>
          {/* 单格被实线从中拆开 + 两枚向外分开的箭头 */}
          <rect x="2.5" y="5" width="19" height="14" rx="2" />
          <path d="M12 5v14" strokeWidth="2" />
          <path d="M9.8 12H5.6M7.6 9.6L5.2 12l2.4 2.4" strokeWidth="1.7" />
          <path d="M14.2 12h4.2M16.4 9.6l2.4 2.4-2.4 2.4" strokeWidth="1.7" />
        </svg>
      );
    case "wrap":
      return (
        <svg {...s}>
          {/* 上行长线 + 右侧折返箭头回到下行 */}
          <path d="M3.5 6.5h17" />
          <path d="M3.5 12h13.5a3.2 3.2 0 0 1 0 6.4h-6.2" />
          <path d="M13.2 15.8L10.4 18.4l2.8 2.6" strokeWidth="1.9" />
          <path d="M3.5 18.4h4.2" />
        </svg>
      );
    case "cellLeft":
      return (
        <svg {...s}>
          {/* 单元格左边框高亮 + 三条左对齐文字线 */}
          <rect x="3" y="4" width="18" height="16" rx="1.8" opacity=".4" />
          <path d="M6.2 7v10" strokeWidth="1.3" opacity=".5" />
          <path d="M6.5 8.5h11M6.5 12h6.8M6.5 15.5h9.2" strokeWidth="2" />
        </svg>
      );
    case "cellCenter":
      return (
        <svg {...s}>
          {/* 单元格 + 三条居中对齐文字线 */}
          <rect x="3" y="4" width="18" height="16" rx="1.8" opacity=".4" />
          <path d="M6.5 8.5h11M8.6 12h6.8M7.4 15.5h9.2" strokeWidth="2" />
        </svg>
      );
    case "cellRight":
      return (
        <svg {...s}>
          {/* 单元格右边框高亮 + 三条右对齐文字线 */}
          <rect x="3" y="4" width="18" height="16" rx="1.8" opacity=".4" />
          <path d="M17.8 7v10" strokeWidth="1.3" opacity=".5" />
          <path d="M6.5 8.5h11M10.7 12h6.8M8.3 15.5h9.2" strokeWidth="2" />
        </svg>
      );
    default:
      return null;
  }
}

/**
 * 光标进入表格时显示的专用工具行（方案 2：图标 + 短中文标签，零理解成本）；
 * 对齐 3 项保持纯图形，不可用操作自动置灰禁用。
 */
export const TABLE_TOOLBAR: RichToolBtn[] = [
  { key: "delRow", label: "删行", title: "删除当前行", icon: <TableToolIcon name="delRow" size={16} />, run: (e) => e.chain().focus().deleteRow().run(), disabled: (e) => !e.can().deleteRow() },
  { key: "delCol", label: "删列", title: "删除当前列", icon: <TableToolIcon name="delCol" size={16} />, run: (e) => e.chain().focus().deleteColumn().run(), disabled: (e) => !e.can().deleteColumn() },
  { key: "sep1", title: "", icon: null, run: () => {} },
  { key: "merge", label: "合并", title: "合并选中单元格（先拖选多个单元格）", icon: <TableToolIcon name="merge" size={16} />, run: (e) => e.chain().focus().mergeCells().run(), disabled: (e) => !e.can().mergeCells() },
  { key: "split", label: "拆分", title: "拆分当前合并单元格", icon: <TableToolIcon name="split" size={16} />, run: (e) => e.chain().focus().splitCell().run(), disabled: (e) => !e.can().splitCell() },
  { key: "sep2", title: "", icon: null, run: () => {} },
  {
    key: "wrap", label: "换行", title: "自动换行：关闭后单元格内容不折行（整表生效）", icon: <TableToolIcon name="wrap" size={16} />,
    run: (e) => {
      const on = !e.getAttributes("table").nowrap;
      e.chain().focus().updateAttributes("table", { nowrap: on ? "1" : null }).run();
    },
    active: (e) => !e.getAttributes("table").nowrap,
  },
  { key: "sep3", title: "", icon: null, run: () => {} },
  { key: "cellLeft", title: "单元格内容左对齐", icon: <TableToolIcon name="cellLeft" size={16} />, run: (e) => e.chain().focus().setTextAlign("left").run() },
  { key: "cellCenter", title: "单元格内容居中", icon: <TableToolIcon name="cellCenter" size={16} />, run: (e) => e.chain().focus().setTextAlign("center").run() },
  { key: "cellRight", title: "单元格内容右对齐", icon: <TableToolIcon name="cellRight" size={16} />, run: (e) => e.chain().focus().setTextAlign("right").run() },
];

export const RICH_TOOLBAR: RichToolBtn[] = [  { key: "bold", title: "加粗 (Ctrl+B)", icon: <Bold size={15} />, run: (e) => e.chain().focus().toggleBold().run(), active: (e) => e.isActive("bold") },
  { key: "italic", title: "斜体 (Ctrl+I)", icon: <Italic size={15} />, run: (e) => e.chain().focus().toggleItalic().run(), active: (e) => e.isActive("italic") },
  { key: "underline", title: "下划线 (Ctrl+U)", icon: <UnderlineIcon size={15} />, run: (e) => e.chain().focus().toggleUnderline().run(), active: (e) => e.isActive("underline") },
  { key: "strike", title: "删除线", icon: <Strikethrough size={15} />, run: (e) => e.chain().focus().toggleStrike().run(), active: (e) => e.isActive("strike") },
  sep(1),
  { key: "h1", title: "一级标题", icon: <Heading1 size={15} />, run: (e) => e.chain().focus().toggleHeading({ level: 1 }).run(), active: (e) => e.isActive("heading", { level: 1 }) },
  { key: "h2", title: "二级标题", icon: <Heading2 size={15} />, run: (e) => e.chain().focus().toggleHeading({ level: 2 }).run(), active: (e) => e.isActive("heading", { level: 2 }) },
  { key: "h3", title: "三级标题", icon: <Heading3 size={15} />, run: (e) => e.chain().focus().toggleHeading({ level: 3 }).run(), active: (e) => e.isActive("heading", { level: 3 }) },
  { key: "paragraph", title: "正文", icon: <Paragraph size={15} />, run: (e) => e.chain().focus().setParagraph().run(), active: (e) => e.isActive("paragraph") },
  sep(2),
  { key: "ul", title: "无序列表", icon: <List size={15} />, run: (e) => e.chain().focus().toggleBulletList().run(), active: (e) => e.isActive("bulletList") },
  { key: "ol", title: "有序列表", icon: <ListOrdered size={15} />, run: (e) => e.chain().focus().toggleOrderedList().run(), active: (e) => e.isActive("orderedList") },
  sep(3),
  { key: "alignL", title: "左对齐", icon: <AlignIcon dir="left" />, run: (e) => e.chain().focus().setTextAlign("left").run(), active: (e) => e.isActive({ textAlign: "left" }) },
  { key: "alignC", title: "居中", icon: <AlignIcon dir="center" />, run: (e) => e.chain().focus().setTextAlign("center").run(), active: (e) => e.isActive({ textAlign: "center" }) },
  { key: "alignR", title: "右对齐", icon: <AlignIcon dir="right" />, run: (e) => e.chain().focus().setTextAlign("right").run(), active: (e) => e.isActive({ textAlign: "right" }) },
  sep(4),
  { key: "link", title: "插入链接", icon: <LinkIcon size={15} />, run: insertLink, active: (e) => e.isActive("link") },
  { key: "formula", title: "插入公式 (LaTeX)", icon: <FormulaIcon size={15} />, run: () => {} },
  { key: "image", title: "插入图片（本地文件）", icon: <ImagePlus size={15} />, run: insertImage },
  { key: "table", title: "插入表格", icon: <TableIcon size={15} />, run: (e) => e.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
  { key: "clear", title: "清除格式", icon: <Eraser size={15} />, run: clearFormat },
  sep(5),
  { key: "undo", title: "撤销 (Ctrl+Z)", icon: <Undo2 size={15} />, run: (e) => e.chain().focus().undo().run() },
  { key: "redo", title: "重做 (Ctrl+Y)", icon: <Redo2 size={15} />, run: (e) => e.chain().focus().redo().run() },
];

/** 边框预设色板（另支持取色器任意自定义色） */
export const TABLE_BORDER_COLORS = [
  "#d9e2dc", "#8c9a93", "#111827", "#007AFF", "#d96a5e", "#e0a03a", "#3f8f6b", "#ffffff",
] as const;
/** 单元格底色预设（另支持取色器任意自定义色） */
export const TABLE_CELL_BG_COLORS = [
  "#f6f8f7", "#ffffff", "#fdf6e3", "#eaf3ee", "#eaf1fb", "#fdecec", "#f3e8fb", "#e6f4fa",
] as const;

/**
 * 表格边框：直接在事务里改 table 节点的 borderCss 属性。
 * 不用 editor.commands.updateAttributes("table", …)：它只认选区范围内命中的节点，
 * 光标停在单元格里时永远拿不到 table 祖先，点了没反应（用户批注「边框选了不起作用」）。
 */
export function applyTableBorder(editor: Editor, css: string): boolean {
  const { state, view } = editor;
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth);
    if (node.type.name === "table") {
      view.dispatch(state.tr.setNodeMarkup($from.before(depth), undefined, { ...node.attrs, borderCss: css }));
      return true;
    }
  }
  return false;
}

const isCellName = (name: string) => name === "tableCell" || name === "tableHeader";

/**
 * 收集当前选区覆盖的全部单元格起点位置：
 * - CellSelection（拖拽 / Shift 区域 / 整行整列）：按 forEachCell 取矩形内所有格；
 * - 普通光标 / 文字选区：起点格 + 跨越的中间格 + 终点格，去重。
 */
function selectedCellPositions(editor: Editor): number[] {
  const { state } = editor;
  const sel = state.selection;
  const out: number[] = [];
  const seen = new Set<number>();
  const push = (pos: number | null) => {
    if (pos == null || seen.has(pos)) return;
    seen.add(pos);
    out.push(pos);
  };
  if (sel instanceof CellSelection) {
    sel.forEachCell((_node, pos) => push(pos));
    return out;
  }
  const cellAt = ($p: typeof sel.$from): number | null => {
    for (let d = $p.depth; d > 0; d--) {
      if (isCellName($p.node(d).type.name)) return $p.before(d);
    }
    return null;
  };
  push(cellAt(sel.$from));
  state.doc.nodesBetween(sel.from, sel.to, (node, pos) => {
    if (isCellName(node.type.name)) {
      push(pos);
      return false;
    }
    return true;
  });
  push(cellAt(sel.$to));
  return out;
}

/**
 * 单元格底色：整格 / 文字选区 / CellSelection 区域内的所有单元格都刷上颜色。
 * 不用 editor.commands.setCellAttribute("bg", …)：那条命令要求选区必须是 CellSelection，
 * 普通光标（点进某个格子）直接返回 false，所以「底色选了不变」（用户批注）。
 */
export function applyCellBg(editor: Editor, color: string | null): boolean {
  const { state, view } = editor;
  const targets = selectedCellPositions(editor);
  if (!targets.length) return false;
  const tr = state.tr;
  for (const pos of targets) {
    const node = tr.doc.nodeAt(pos);
    if (!node || !isCellName(node.type.name)) continue;
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, bg: color });
  }
  view.dispatch(tr);
  return true;
}

/** 单元格文字颜色：作用于选区全部单元格，null 表示恢复默认字色 */
export function applyCellTextColor(editor: Editor, color: string | null): boolean {
  const { state, view } = editor;
  const targets = selectedCellPositions(editor);
  if (!targets.length) return false;
  const tr = state.tr;
  for (const pos of targets) {
    const node = tr.doc.nodeAt(pos);
    if (!node || !isCellName(node.type.name)) continue;
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, fg: color });
  }
  view.dispatch(tr);
  return true;
}

/**
 * 单元格边框（WPS/Excel 语义）：只改**被选中的所有单元格**的指定边，
 * 不是整张表统一改。side=all 刷四边、none 清四边。
 */
export type BorderSide = "top" | "right" | "bottom" | "left" | "all" | "none";

export function applyCellBorder(
  editor: Editor,
  side: BorderSide,
  width: number,
  color: string,
  style: BorderStyleName = "solid",
): boolean {
  const { state, view } = editor;
  const targets = selectedCellPositions(editor);
  if (!targets.length) return false;
  const tr = state.tr;
  const value = side === "none" || style === "none" ? "none" : formatBorder(width, style, color);
  for (const pos of targets) {
    const node = tr.doc.nodeAt(pos);
    if (!node || !isCellName(node.type.name)) continue;
    const attrs: Record<string, unknown> = { ...node.attrs };
    const put = (key: string) => { attrs[key] = value; };
    if (side === "all" || side === "none") {
      put("bdTop");
      put("bdRight");
      put("bdBottom");
      put("bdLeft");
    } else {
      put("bd" + side.charAt(0).toUpperCase() + side.slice(1));
    }
    tr.setNodeMarkup(pos, undefined, attrs);
  }
  view.dispatch(tr);
  return true;
}

/** WPS / Excel 式边框预设：按选区矩形决定哪些边画、哪些边清空 */
export type BorderPreset = {
  id: string;
  label: string;
  outer?: boolean;
  innerH?: boolean;
  innerV?: boolean;
  sides?: BorderSide4[];
};

export const BORDER_PRESETS: BorderPreset[] = [
  { id: "none", label: "无框" },
  { id: "all", label: "全部边框", outer: true, innerH: true, innerV: true },
  { id: "outer", label: "外框", outer: true },
  { id: "outer-h", label: "外框 + 内部横线", outer: true, innerH: true },
  { id: "outer-v", label: "外框 + 内部竖线", outer: true, innerV: true },
  { id: "inner-h", label: "仅内部横线", innerH: true },
  { id: "inner-v", label: "仅内部竖线", innerV: true },
  { id: "top", label: "上边框", sides: ["top"] },
  { id: "bottom", label: "下边框", sides: ["bottom"] },
  { id: "left", label: "左边框", sides: ["left"] },
  { id: "right", label: "右边框", sides: ["right"] },
  { id: "top-bottom", label: "上下边框", sides: ["top", "bottom"] },
];

export function applyBorderPreset(
  editor: Editor,
  preset: BorderPreset,
  width: number,
  style: BorderStyleName,
  color: string,
): boolean {
  const { state, view } = editor;
  const sel = state.selection;
  if (!(sel instanceof CellSelection)) return false;
  let rect;
  try {
    rect = selectedRect(state);
  } catch {
    return false;
  }
  const selRows = rect.bottom - rect.top;
  const selCols = rect.right - rect.left;
  const value = style === "none" ? "none" : formatBorder(width, style, color);
  const tr = state.tr;
  let changed = false;
  sel.forEachCell((node, pos) => {
    if (!isCellName(node.type.name)) return;
    const cell = rect.map.findCell(pos - rect.tableStart);
    if (!cell) return;
    const r0 = cell.top - rect.top;
    const c0 = cell.left - rect.left;
    const r1 = cell.bottom - rect.top - 1;
    const c1 = cell.right - rect.left - 1;
    const sides = preset.sides ?? [];
    const top = (r0 === 0 && (preset.outer || sides.includes("top"))) || (r0 > 0 && !!preset.innerH);
    const bottom = (r1 === selRows - 1 && (preset.outer || sides.includes("bottom"))) || (r1 < selRows - 1 && !!preset.innerH);
    const left = (c0 === 0 && (preset.outer || sides.includes("left"))) || (c0 > 0 && !!preset.innerV);
    const right = (c1 === selCols - 1 && (preset.outer || sides.includes("right"))) || (c1 < selCols - 1 && !!preset.innerV);
    tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      bdTop: top ? value : "none",
      bdBottom: bottom ? value : "none",
      bdLeft: left ? value : "none",
      bdRight: right ? value : "none",
    });
    changed = true;
  });
  if (!changed) return false;
  view.dispatch(tr);
  return true;
}

/** WPS / Excel 式边框预设的可视化小图标 */
function BorderPresetIcon({ preset }: { preset: BorderPreset }) {
  const s = { stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "square" as const };
  return (
    <svg width={20} height={20} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <rect x={2} y={2} width={16} height={16} stroke="currentColor" strokeOpacity={0.16} strokeWidth={1} />
      {preset.outer && <rect x={2.75} y={2.75} width={14.5} height={14.5} {...s} />}
      {preset.innerH && <path d="M2.75 10h14.5" {...s} />}
      {preset.innerV && <path d="M10 2.75v14.5" {...s} />}
      {preset.sides?.includes("top") && <path d="M2.75 2.75h14.5" {...s} />}
      {preset.sides?.includes("bottom") && <path d="M2.75 17.25h14.5" {...s} />}
      {preset.sides?.includes("left") && <path d="M2.75 2.75v14.5" {...s} />}
      {preset.sides?.includes("right") && <path d="M17.25 2.75v14.5" {...s} />}
      {preset.id === "none" && <path d="M4 4l12 12M16 4L4 16" {...s} strokeOpacity={0.55} />}
    </svg>
  );
}

const BORDER_STYLES: { value: BorderStyleName; label: string }[] = [
  { value: "solid", label: "实线" },
  { value: "dashed", label: "虚线" },
  { value: "dotted", label: "点线" },
  { value: "double", label: "双线" },
];
const BORDER_WIDTHS = [0.5, 1, 1.5, 2, 3];
/** 单元格文字颜色预设（另支持取色器任意自定义色） */
export const TABLE_TEXT_COLORS = [
  "#1f2328", "#57606a", "#007AFF", "#d96a5e", "#3f8f6b", "#a8641a", "#7c4dff", "#ffffff",
] as const;
const RECENT_KEY = "infocard.table-recent-colors";
type StyleKind = "border" | "bg" | "text";
type RecentColors = Record<StyleKind, string[]>;
const emptyRecent = (): RecentColors => ({ border: [], bg: [], text: [] });

function loadRecent(): RecentColors {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return emptyRecent();
    const v = JSON.parse(raw) as Partial<RecentColors>;
    const clean = (x: unknown) => Array.isArray(x) ? x.filter((s): s is string => typeof s === "string").slice(0, 8) : [];
    return { border: clean(v.border), bg: clean(v.bg), text: clean(v.text) };
  } catch {
    return emptyRecent();
  }
}

/** 表格样式三个分区的 SVG 入口图标 */
function TableStyleIcon({ kind, size = 16 }: { kind: StyleKind; size?: number }) {
  const s = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
  if (kind === "border") {
    return <svg {...s}><rect x="3" y="3" width="18" height="18" rx="1.5" /><path d="M3 12h18M12 3v18" strokeWidth="1.3" /></svg>;
  }
  if (kind === "bg") {
    return <svg {...s}><path d="M9 3l9 9-7.5 7.5a2 2 0 0 1-2.8 0L3.5 15.3a2 2 0 0 1 0-2.8L9 3z" /><path d="M6.5 9.5l8 8M19 15s2 2.2 2 3.5a2 2 0 1 1-4 0c0-1.3 2-3.5 2-3.5z" strokeWidth="1.5" /></svg>;
  }
  return <svg {...s}><path d="M4 17l5-12 5 12M5.8 12.5h6.4" /><path d="M15 17h6" strokeWidth="2.2" /></svg>;
}

/**
 * 表格「边框 / 底色 / 文字颜色」：统一图标化面板，三区分工明确。
 * 入口与分区 tab 全部使用 SVG 符号；自定义色、线型、粗细保留，
 * 所写属性（data-bg / data-fg / data-bd-*）与 HTML / DOCX 导出共用同一份解析。
 */
export function TableStyleMenu({ editor }: { editor: Editor | null }) {
  const [open, setOpen] = useState<StyleKind | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [recent, setRecent] = useState<RecentColors>(loadRecent);
  const [bWidth, setBWidth] = useState(1);
  const [bStyle, setBStyle] = useState<BorderStyleName>("solid");
  const [bColor, setBColor] = useState("#d9e2dc");
  const [bgColor, setBgColor] = useState("#eaf1fb");
  const [fgColor, setFgColor] = useState("#1f2328");

  // 点外面关闭
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target;
      if (t instanceof Element && t.closest(".ee-table-style-pop, .ee-table-style-btn")) return;
      setOpen(null);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [open]);

  // 落位：贴按钮下方，越界就收回到窗口内
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = wrapRef.current?.querySelector<HTMLElement>(`[data-open="${open}"]`);
    const pop = popRef.current;
    if (!trigger || !pop) return;
    const r = trigger.getBoundingClientRect();
    const w = pop.offsetWidth || 264;
    const h = pop.offsetHeight || 280;
    const m = 6;
    setPos({
      left: Math.max(m, Math.min(r.left, window.innerWidth - w - m)),
      top: Math.max(m, Math.min(r.bottom + 4, window.innerHeight - h - m)),
    });
  }, [open]);

  if (!editor) return null;
  const borderCss = String(editor.getAttributes("table").borderCss ?? "");
  const parsed = parseBorder(borderCss);
  const width = bWidth || parsed?.width || 1;
  const style = bStyle || parsed?.style || "solid";
  const color = bColor || parsed?.color || "#d9e2dc";

  const pushRecent = (kind: StyleKind, c: string) => {
    const hex = toHexColor(c, "#007AFF");
    setRecent((prev) => {
      const next: RecentColors = { ...prev, [kind]: [hex, ...prev[kind].filter((x) => x.toLowerCase() !== hex)].slice(0, 8) };
      try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  };

  const applyPreset = (preset: BorderPreset) => {
    if (preset.id !== "none") pushRecent("border", color);
    const ok = applyBorderPreset(editor, preset, width, style, color);
    if (!ok) applyCellBorder(editor, preset.id === "none" ? "none" : "all", width, color, style);
  };
  const setBg = (c: string | null) => {
    if (c) pushRecent("bg", c);
    applyCellBg(editor, c);
  };
  const setFg = (c: string | null) => {
    if (c) pushRecent("text", c);
    applyCellTextColor(editor, c);
  };
  const toggle = (kind: StyleKind) => {
    setPos(null);
    setOpen(open === kind ? null : kind);
  };

  const palette = (kind: StyleKind, colors: readonly string[], current: string, pick: (c: string) => void, fallback: string) => (
    <>
      <div className="ee-table-style-row is-wrap">
        {kind !== "border" && (
          <button type="button" className="ee-table-style-chip" title="恢复默认" onClick={() => (kind === "bg" ? setBg(null) : setFg(null))}>默认</button>
        )}
        {colors.map((c) => (
          <button
            key={c}
            type="button"
            className={`ee-table-swatch${current.toLowerCase() === c.toLowerCase() ? " on" : ""}`}
            style={{ background: c }}
            title={`${kind === "border" ? "边框" : kind === "bg" ? "底色" : "文字"}颜色 ${c}`}
            onClick={() => pick(c)}
          />
        ))}
        <input
          type="color"
          className="ee-table-color-input"
          value={toHexColor(current, fallback)}
          title="自定义颜色"
          aria-label={`自定义${kind}颜色`}
          onChange={(e) => pick(e.target.value)}
        />
        <input
          type="text"
          className="ee-table-style-hex"
          value={toHexColor(current, fallback)}
          title="输入 HEX 颜色"
          aria-label={`HEX ${kind}颜色`}
          onChange={(e) => { if (/^#?[0-9a-fA-F]{0,6}$/.test(e.target.value)) pick(toHexColor(e.target.value, current)); }}
        />
      </div>
      {recent[kind].length > 0 && (
        <div className="ee-table-style-row is-wrap is-recent">
          {recent[kind].map((c) => (
            <button
              key={c}
              type="button"
              className={`ee-table-swatch${current.toLowerCase() === c.toLowerCase() ? " on" : ""}`}
              style={{ background: c }}
              title={`最近使用 ${c}`}
              onClick={() => pick(c)}
            />
          ))}
        </div>
      )}
    </>
  );

  return (
    <div className="ee-table-style" ref={wrapRef}>
      {(["border", "bg", "text"] as StyleKind[]).map((kind) => (
        <button
          key={kind}
          type="button"
          data-open={kind}
          className={`ee-table-tool-btn ee-table-style-btn${open === kind ? " active" : ""}`}
          title={kind === "border" ? "表格边框：预设、线型、粗细与自定义颜色" : kind === "bg" ? "单元格底色：预设与自定义颜色" : "文字颜色：预设与自定义颜色"}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => toggle(kind)}
        >
          <TableStyleIcon kind={kind} />
        </button>
      ))}
      {open && (
        <div
          ref={popRef}
          className={`ee-table-style-pop is-${open}`}
          style={{
            position: "fixed",
            left: pos?.left ?? -9999,
            top: pos?.top ?? -9999,
            visibility: pos ? "visible" : "hidden",
          }}
        >
          <div className="ee-table-style-tabs" role="tablist">
            {(["border", "bg", "text"] as StyleKind[]).map((kind) => (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={open === kind}
                className={`ee-table-style-tab${open === kind ? " on" : ""}`}
                title={kind === "border" ? "边框" : kind === "bg" ? "底色" : "文字颜色"}
                onClick={() => { setPos(null); setOpen(kind); }}
              >
                <TableStyleIcon kind={kind} size={16} />
              </button>
            ))}
          </div>
          {open === "border" ? (
            <>
              <div className="ee-border-presets">
                {BORDER_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="ee-border-preset"
                    title={p.label}
                    aria-label={p.label}
                    onClick={() => applyPreset(p)}
                  >
                    <BorderPresetIcon preset={p} />
                  </button>
                ))}
              </div>
              <div className="ee-table-style-sep" />
              <div className="ee-table-style-row is-wrap">
                {BORDER_STYLES.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    className={`ee-table-style-chip${style === o.value ? " on" : ""}`}
                    title={o.label}
                    onClick={() => setBStyle(o.value)}
                  >
                    <span className={`ee-border-line is-${o.value}`} />
                  </button>
                ))}
                <span className="ee-table-style-mini-sep" />
                {BORDER_WIDTHS.map((w) => (
                  <button
                    key={w}
                    type="button"
                    className={`ee-table-style-chip is-num${width === w ? " on" : ""}`}
                    title={`${w} px`}
                    onClick={() => setBWidth(w)}
                  >{w}</button>
                ))}
                <input
                  type="number"
                  className="ee-table-style-num"
                  min={0.25}
                  max={12}
                  step={0.25}
                  value={width}
                  title="自定义边框粗细 0.25–12 px"
                  aria-label="自定义边框粗细"
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v >= 0.25 && v <= 12) setBWidth(v);
                  }}
                />
              </div>
              <div className="ee-table-style-sep" />
              {palette("border", TABLE_BORDER_COLORS, color, (c) => {
                const hex = toHexColor(c, "#d9e2dc");
                setBColor(hex);
                pushRecent("border", hex);
              }, "#d9e2dc")}
            </>
          ) : open === "bg" ? (
            palette("bg", TABLE_CELL_BG_COLORS, bgColor, (c) => { setBgColor(c); setBg(c); }, "#eaf1fb")
          ) : (
            palette("text", TABLE_TEXT_COLORS, fgColor, (c) => { setFgColor(c); setFg(c); }, "#1f2328")
          )}
        </div>
      )}
    </div>
  );
}
