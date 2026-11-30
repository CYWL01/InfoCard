import type { ReactNode } from "react";
import type { Editor } from "@tiptap/react";
import {
  Bold, Italic, Underline as UnderlineIcon, Strikethrough,
  Heading1, Heading2, Heading3, Paragraph, AlignLeft, AlignCenter, AlignRight,
  List, ListOrdered, Link as LinkIcon, Table as TableIcon,
  Undo2, Redo2, Eraser, Braces as FormulaIcon, ImagePlus,
} from "../../lib/phosphor-icons";
import { handleImageFiles, setCurrentColumnWidth, setCurrentRowHeight } from "./RichTextEditor";

/** 富文本工具栏按钮：编辑条目窗口与 OCR 结果窗口共用同一套定义 */
export type RichToolBtn = {
  key: string;
  title: string;
  icon: ReactNode | null;
  run: (e: Editor) => void;
  active?: (e: Editor) => boolean;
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

/**
 * 两个编辑器窗口共用的完整工具栏（20 按钮 + 5 分隔线）。
 * 顺序、图标、title、行为在此唯一定义，保证两个窗口完全一致。
 */
/** 光标进入表格时显示的专用工具行；每项都有完整 title 鼠标提示。 */
export const TABLE_TOOLBAR: RichToolBtn[] = [
  { key: "rowBefore", title: "在上方插入一行", icon: "行↑", run: (e) => e.chain().focus().addRowBefore().run() },
  { key: "rowAfter", title: "在下方插入一行", icon: "行↓", run: (e) => e.chain().focus().addRowAfter().run() },
  { key: "colBefore", title: "在左侧插入一列", icon: "列←", run: (e) => e.chain().focus().addColumnBefore().run() },
  { key: "colAfter", title: "在右侧插入一列", icon: "列→", run: (e) => e.chain().focus().addColumnAfter().run() },
  { key: "delRow", title: "删除当前行", icon: "删行", run: (e) => e.chain().focus().deleteRow().run() },
  { key: "delCol", title: "删除当前列", icon: "删列", run: (e) => e.chain().focus().deleteColumn().run() },
  { key: "sep1", title: "", icon: null, run: () => {} },
  { key: "merge", title: "合并选中单元格", icon: "合并", run: (e) => e.chain().focus().mergeCells().run() },
  { key: "split", title: "拆分当前单元格", icon: "拆分", run: (e) => e.chain().focus().splitCell().run() },
  { key: "headRow", title: "切换表头行", icon: "表头行", run: (e) => e.chain().focus().toggleHeaderRow().run() },
  { key: "headCol", title: "切换表头列", icon: "表头列", run: (e) => e.chain().focus().toggleHeaderColumn().run() },
  { key: "sep2", title: "", icon: null, run: () => {} },
  {
    key: "rowHeight", title: "设置当前行高（像素，0 表示自动）", icon: "行高",
    run: (e) => {
      const current = Number(e.getAttributes("tableRow").height) || 0;
      const raw = window.prompt("行高（像素，0 或留空表示自动）", String(current || ""));
      if (raw === null) return;
      setCurrentRowHeight(e, Math.max(0, Math.min(400, Number(raw) || 0)) || null);
    },
  },
  {
    key: "colWidth", title: "设置当前单元格列宽（像素，0 表示自动）", icon: "列宽",
    run: (e) => {
      const list = e.getAttributes("tableCell").colwidth;
      const current = Math.round(Number(Array.isArray(list) ? list[0] : 0) || 0);
      const raw = window.prompt("列宽（像素，0 或留空表示自动）", String(current || ""));
      if (raw === null) return;
      setCurrentColumnWidth(e, Math.max(0, Math.min(1200, Number(raw) || 0)) || null);
    },
  },
  { key: "sep3", title: "", icon: null, run: () => {} },
  { key: "cellLeft", title: "单元格内容左对齐", icon: "左", run: (e) => e.chain().focus().setTextAlign("left").run() },
  { key: "cellCenter", title: "单元格内容居中", icon: "中", run: (e) => e.chain().focus().setTextAlign("center").run() },
  { key: "cellRight", title: "单元格内容右对齐", icon: "右", run: (e) => e.chain().focus().setTextAlign("right").run() },
];

export const RICH_TOOLBAR: RichToolBtn[] = [
  { key: "bold", title: "加粗 (Ctrl+B)", icon: <Bold size={15} />, run: (e) => e.chain().focus().toggleBold().run(), active: (e) => e.isActive("bold") },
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
  { key: "alignL", title: "左对齐", icon: <AlignLeft size={15} />, run: (e) => e.chain().focus().setTextAlign("left").run(), active: (e) => e.isActive({ textAlign: "left" }) },
  { key: "alignC", title: "居中", icon: <AlignCenter size={15} />, run: (e) => e.chain().focus().setTextAlign("center").run(), active: (e) => e.isActive({ textAlign: "center" }) },
  { key: "alignR", title: "右对齐", icon: <AlignRight size={15} />, run: (e) => e.chain().focus().setTextAlign("right").run(), active: (e) => e.isActive({ textAlign: "right" }) },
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
