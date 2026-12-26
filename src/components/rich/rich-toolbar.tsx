import type { ReactNode } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/react";
import {
  Bold, Italic, Underline as UnderlineIcon, Strikethrough,
  Heading1, Heading2, Heading3, Paragraph,
  List, ListOrdered, Link as LinkIcon, Table as TableIcon,
  Undo2, Redo2, Eraser, ImagePlus,
} from "../../lib/phosphor-icons";
import { api } from "../../lib/api";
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

/** 边框可选颜色（默认灰绿，最深是墨黑，最后一个是强调红） */
export const TABLE_BORDER_COLORS = ["#d9e2dc", "#8c9a93", "#111827", "#d96a5e"] as const;
/** 单元格底色可选（浅到接近白，扣完「无」用） */
export const TABLE_CELL_BG_COLORS = ["#f6f8f7", "#fdf6e3", "#eaf3ee", "#eaf1fb", "#fdecec"] as const;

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

/**
 * 单元格底色：光标所在格 / CellSelection 里所有格都刷上颜色。
 * 不用 editor.commands.setCellAttribute("bg", …)：那条命令要求选区必须是 CellSelection，
 * 普通光标（点进某个格子）直接返回 false，所以「底色选了不变」（用户批注）。
 */
export function applyCellBg(editor: Editor, color: string | null): boolean {
  const { state, view } = editor;
  const { from, to, empty } = state.selection;
  const isCell = (name: string) => name === "tableCell" || name === "tableHeader";
  const tr = state.tr;
  let hits = 0;
  if (empty) {
    // 光标：只刷光标所在的那一格
    const { $from } = state.selection;
    for (let depth = $from.depth; depth > 0; depth--) {
      const node = $from.node(depth);
      if (isCell(node.type.name)) {
        tr.setNodeMarkup($from.before(depth), undefined, { ...node.attrs, bg: color });
        hits++;
        break;
      }
    }
  } else {
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (isCell(node.type.name)) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, bg: color });
        hits++;
        return false;
      }
      return true;
    });
  }
  // 临时探针：底色到底打没打上（定位完删除）
  const chain: string[] = [];
  for (let d = state.selection.$from.depth; d > 0; d--) chain.push(state.selection.$from.node(d).type.name);
  void api.logLine(
    `[tbl-bg] color=${color ?? "null"} empty=${empty} from=${from} to=${to} hits=${hits} chain=${chain.join(">")}`,
  );
  if (!hits) return false;
  view.dispatch(tr);
  try {
    const $from = editor.state.selection.$from;
    for (let d = $from.depth; d > 0; d--) {
      const n = $from.node(d);
      if (n.type.name === "tableCell" || n.type.name === "tableHeader") {
        const dom = editor.view.nodeDOM($from.before(d)) as HTMLElement | null;
        void api.logLine(
          `[tbl-bg] after cell=${n.type.name} bg=${String(n.attrs.bg)} dom=${dom ? dom.tagName + " style=" + (dom.getAttribute("style") ?? "") : "none"}`,
        );
        break;
      }
    }
  } catch (e) {
    void api.logLine(`[tbl-bg] after probe fail ${String(e)}`);
  }
  return true;
}

/**
 * 单元格边框（WPS/Excel 语义）：只改**被选中的单元格**的指定边，
 * 不是整张表统一改。side=all 刷四边、none 清四边。
 */
export type BorderSide = "top" | "right" | "bottom" | "left" | "all" | "none";

export function applyCellBorder(editor: Editor, side: BorderSide, width: number, color: string): boolean {
  const { state, view } = editor;
  const isCell = (n: string) => n === "tableCell" || n === "tableHeader";
  const targets: number[] = [];
  const { from, to, empty, $from } = state.selection;
  if (empty) {
    for (let d = $from.depth; d > 0; d--) {
      if (isCell($from.node(d).type.name)) {
        targets.push($from.before(d));
        break;
      }
    }
  } else {
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (isCell(node.type.name)) {
        targets.push(pos);
        return false;
      }
      return true;
    });
  }
  if (!targets.length) return false;
  const tr = state.tr;
  const value = side === "none" ? null : `${width}px ${color}`;
  for (const pos of targets) {
    const node = tr.doc.nodeAt(pos);
    if (!node) continue;
    const attrs: Record<string, unknown> = { ...node.attrs };
    const put = (key: string) => {
      attrs[key] = value;
    };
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

/**
 * 表格「边框 / 底色」：入口只在表格工具栏（右键菜单里不再出现）。
 * 点开的浮层与工具栏下拉（.select-field-menu）同一套底板/边框/阴影/圆角。
 */
export function TableStyleMenu({ editor }: { editor: Editor | null }) {
  const [open, setOpen] = useState<"border" | "bg" | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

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
    const w = pop.offsetWidth || 190;
    const h = pop.offsetHeight || 80;
    const m = 6;
    setPos({
      left: Math.max(m, Math.min(r.left, window.innerWidth - w - m)),
      top: Math.max(m, Math.min(r.bottom + 4, window.innerHeight - h - m)),
    });
  }, [open]);

  if (!editor) return null;
  const borderCss = String(editor.getAttributes("table").borderCss ?? "");
  const width = Number((borderCss.match(/^(\d+(?:\.\d+)?)px/) ?? [])[1] ?? 1) || 1;
  const color = (borderCss.match(/(#[0-9a-fA-F]{3,8}|rgba?\([^)]*\))/) ?? [])[1] ?? "#d9e2dc";
  const setBorder = (css: string) => {
    applyTableBorder(editor, css);
  };
  const setBg = (c: string | null) => {
    applyCellBg(editor, c);
  };

  const toggle = (kind: "border" | "bg") => {
    setPos(null);
    setOpen(open === kind ? null : kind);
  };

  return (
    <div className="ee-table-style" ref={wrapRef}>
      <button
        type="button"
        data-open="border"
        className={`ee-table-tool-btn${open === "border" ? " active" : ""}`}
        title="表格边框：粗细与颜色（整表生效）"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => toggle("border")}
      >
        边框
      </button>
      <button
        type="button"
        data-open="bg"
        className={`ee-table-tool-btn${open === "bg" ? " active" : ""}`}
        title="单元格底色（先选中单元格）"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => toggle("bg")}
      >
        底色
      </button>
      {open && (
        <div
          ref={popRef}
          className="ee-table-style-pop"
          style={{
            position: "fixed",
            left: pos?.left ?? -9999,
            top: pos?.top ?? -9999,
            visibility: pos ? "visible" : "hidden",
          }}
        >
          {open === "border" ? (
            <>
              <div className="ee-table-style-hint">先选中单元格 / 一串单元格，再点要改的边</div>
              <div className="ee-table-style-row">
                {[
                  { label: "上", side: "top" as BorderSide },
                  { label: "下", side: "bottom" as BorderSide },
                  { label: "左", side: "left" as BorderSide },
                  { label: "右", side: "right" as BorderSide },
                ].map((o) => (
                  <button
                    key={o.side}
                    type="button"
                    className="ee-table-style-chip"
                    onClick={() => applyCellBorder(editor, o.side, width, color)}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
              <div className="ee-table-style-row">
                <button
                  type="button"
                  className="ee-table-style-chip"
                  onClick={() => applyCellBorder(editor, "all", width, color)}
                >
                  全部
                </button>
                <button
                  type="button"
                  className="ee-table-style-chip"
                  onClick={() => applyCellBorder(editor, "none", width, color)}
                >
                  无
                </button>
              </div>
              <div className="ee-table-style-row">
                {[1, 2, 3].map((w) => (
                  <button
                    key={w}
                    type="button"
                    className={`ee-table-style-chip${width === w ? " on" : ""}`}
                    onClick={() => applyCellBorder(editor, "all", w, color)}
                  >
                    {w}px
                  </button>
                ))}
              </div>
              <div className="ee-table-style-row">
                {TABLE_BORDER_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className="ee-table-swatch"
                    style={{ background: c }}
                    title={`边框颜色 ${c}`}
                    onClick={() => applyCellBorder(editor, "all", width, c)}
                  />
                ))}
              </div>
            </>
          ) : (
            <div className="ee-table-style-row">
              <button type="button" className="ee-table-style-chip" onClick={() => setBg(null)}>
                无
              </button>
              {TABLE_CELL_BG_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className="ee-table-swatch"
                  style={{ background: c }}
                  title={`单元格底色 ${c}`}
                  onClick={() => setBg(c)}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
