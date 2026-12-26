import type { ReactNode } from "react";
import type { Editor } from "@tiptap/react";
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

/** 富文本工具栏按钮：编辑条目窗口与 OCR 结果窗口共用同一套定义 */export type RichToolBtn = {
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
 * 光标进入表格时显示的专用工具行；每项都有完整 title 鼠标提示。
 * 插入行列不在这里放按钮：鼠标移到底线/竖线上会出现「＋」，点哪里就在哪里插。
 * 行高、列宽、自动列宽/行高一律去掉，表格完全自动排版；只留「自动换行」一个开关。
 */
export const TABLE_TOOLBAR: RichToolBtn[] = [
  { key: "delRow", title: "删除当前行", icon: "删行", run: (e) => e.chain().focus().deleteRow().run() },
  { key: "delCol", title: "删除当前列", icon: "删列", run: (e) => e.chain().focus().deleteColumn().run() },
  { key: "sep1", title: "", icon: null, run: () => {} },
  { key: "merge", title: "合并选中单元格", icon: "合并", run: (e) => e.chain().focus().mergeCells().run() },
  { key: "split", title: "拆分当前单元格", icon: "拆分", run: (e) => e.chain().focus().splitCell().run() },
  { key: "sep2", title: "", icon: null, run: () => {} },
  {
    key: "wrap", title: "自动换行：关闭后单元格内容不折行（整表生效）", icon: "换行",
    run: (e) => {
      const on = !e.getAttributes("table").nowrap;
      e.chain().focus().updateAttributes("table", { nowrap: on ? "1" : null }).run();
    },
    active: (e) => !e.getAttributes("table").nowrap,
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
