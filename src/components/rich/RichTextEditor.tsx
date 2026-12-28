import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Underline from "@tiptap/extension-underline";
import Link from "@tiptap/extension-link";
import TextAlign from "@tiptap/extension-text-align";
import Placeholder from "@tiptap/extension-placeholder";
import { Table, TableRow, TableCell, TableHeader } from "@tiptap/extension-table";
import OrderedList from "@tiptap/extension-ordered-list";
import BulletList from "@tiptap/extension-bullet-list";
import { Mathematics } from "@tiptap/extension-mathematics";
import TiptapImage from "@tiptap/extension-image";
import { CellSelection, cellAround, selectedRect } from "@tiptap/pm/tables";
import { TextSelection } from "@tiptap/pm/state";
import { api, readEditorImage, saveEditorImage } from "../../lib/api";
import { stripClipboardHeader, stripPlainHeader } from "../../lib/html";
import "katex/dist/katex.min.css";
import "./rich-editor.css";

/**
 * 图片节点：文档里只存相对 key（导出时读回二进制），显示时由 NodeView 异步解析成 dataURL。
 * 这样 SQLite 不膨胀，编辑器里也不会出现碎图。
 */
/** 表格行高：TipTap 原生 tableRow 没有 height，补 data-row-height + style.height。 */
const HeightTableRow = TableRow.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      height: {
        default: null,
        parseHTML: (el) => {
          const raw = (el as HTMLElement).getAttribute("data-row-height") || (el as HTMLElement).style.height || "";
          const n = parseFloat(raw);
          return Number.isFinite(n) && n > 0 ? n : null;
        },
        renderHTML: (attrs) => attrs.height ? {
          "data-row-height": String(attrs.height),
          style: `height:${attrs.height}px`,
        } : {},
      },
    };
  },
});

/** 有序列表编号样式：1 / a / A / i / I，靠原生 <ol type> 生效，导出到 HTML/Word 也认 */
export type OrderedVariant = "1" | "a" | "A" | "i" | "I";
/** 无序列表符号：disc • / circle ◦ / square ▪ */
export type BulletVariant = "disc" | "circle" | "square";

const VariantOrderedList = OrderedList.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      variant: {
        default: "1",
        parseHTML: (el) => el.getAttribute("type") || "1",
        renderHTML: (attrs) => (attrs.variant && attrs.variant !== "1" ? { type: attrs.variant } : {}),
      },
    };
  },
});

const VariantBulletList = BulletList.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      variant: {
        default: "disc",
        parseHTML: (el) => el.getAttribute("data-bullet") || "disc",
        renderHTML: (attrs) =>
          attrs.variant && attrs.variant !== "disc" ? { "data-bullet": attrs.variant } : {},
      },
    };
  },
});

/** 给光标所在列表换编号/符号样式；光标不在列表里时先套上列表再设样式 */
export function setOrderedVariant(editor: Editor | null, variant: OrderedVariant): boolean {
  if (!editor) return false;
  if (!editor.isActive("orderedList")) {
    editor.chain().focus().toggleOrderedList().run();
  }
  return editor.chain().focus().updateAttributes("orderedList", { variant }).run();
}

export function setBulletVariant(editor: Editor | null, variant: BulletVariant): boolean {
  if (!editor) return false;
  if (!editor.isActive("bulletList")) {
    editor.chain().focus().toggleBulletList().run();
  }
  return editor.chain().focus().updateAttributes("bulletList", { variant }).run();
}

/** 表格「自动换行」开关：整个表格一个属性，渲染成 data-nowrap，CSS 控制单元格换行。 */
const WrapTable = Table.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      nowrap: {
        default: null,
        parseHTML: (el) => (el.hasAttribute("data-nowrap") ? "1" : null),
        renderHTML: (attrs) => (attrs.nowrap ? { "data-nowrap": "1" } : {}),
      },
      /* 表格边框：整表一个属性，值是完整的 CSS 边框（例如 "1px solid #d9e2dc" 或 "none"），
         通过 CSS 变量 --tbl-border 交给单元格的 border 使用；导出读同一份 attrs。 */
      borderCss: {
        default: null as string | null,
        parseHTML: (el) => el.getAttribute("data-border"),
        renderHTML: (attrs: { borderCss?: string | null }) =>
          attrs.borderCss
            ? { "data-border": attrs.borderCss, style: `--tbl-border:${attrs.borderCss}` }
            : {},
      },
    };
  },
});

/** 表格外侧快捷选择按钮的 SVG 符号：全表 / 行 / 列 */
function TableSelectGlyph({ kind }: { kind: "all" | "row" | "col" }) {
  const cells: [number, number][] =
    kind === "all"
      ? [[0, 0], [1, 0], [2, 0], [0, 1], [1, 1], [2, 1], [0, 2], [1, 2], [2, 2]]
      : kind === "row"
        ? [[0, 1], [1, 1], [2, 1]]
        : [[1, 0], [1, 1], [1, 2]];
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x={1.5} y={1.5} width={13} height={13} rx={1.5} stroke="currentColor" strokeWidth={1.2} opacity={0.55} />
      <path d="M5.83 1.5v13M10.17 1.5v13M1.5 5.83h13M1.5 10.17h13" stroke="currentColor" strokeWidth={0.7} opacity={0.35} />
      {cells.map(([c, r]) => (
        <rect key={`${c}-${r}`} x={2.2 + c * 4.33} y={2.2 + r * 4.33} width={3.6} height={3.6} rx={0.5} fill="currentColor" />
      ))}
    </svg>
  );
}

/** 单元格底色：选中单元格设背景色（"无"= 清空），与边框颜色一起走同一套色板。 */
const cellBgAttrs = {
  bg: {
    default: null as string | null,
    parseHTML: (el: HTMLElement) => el.getAttribute("data-bg"),
    renderHTML: (attrs: { bg?: string | null }) =>
      attrs.bg ? { "data-bg": attrs.bg, style: `background-color:${attrs.bg}` } : {},
  },
};

/**
 * 单元格四边边框（WPS/Excel 语义）：每条边单独存 `{width}px {color}`，
 * 工具栏「边框」按当前选区刷上下左右/全部/无，而不是改整张表。
 * 存成 attr 而不是父表属性，导出 HTML/Word 也能带走。
 */
type CellBorderAttrs = { top?: string | null; right?: string | null; bottom?: string | null; left?: string | null };
const cellBorderAttrs = (() => {
  const one = (key: "top" | "right" | "bottom" | "left") => ({
    default: null as string | null,
    parseHTML: (el: HTMLElement) => el.getAttribute(`data-bd-${key}`),
    renderHTML: () => ({}),
  });
  return { bdTop: one("top"), bdRight: one("right"), bdBottom: one("bottom"), bdLeft: one("left") };
})();
/** 四边合起来写一条 style，避免 renderHTML 里多个 style 键互相覆盖 */
function cellBorderStyle(attrs: CellBorderAttrs): Record<string, string> {
  const parts: string[] = [];
  const map: Array<[keyof CellBorderAttrs, string]> = [
    ["top", "border-top"],
    ["right", "border-right"],
    ["bottom", "border-bottom"],
    ["left", "border-left"],
  ];
  for (const [k, css] of map) {
    const v = attrs[k];
    if (v) parts.push(`${css}:${v}`);
  }
  const out: Record<string, string> = {};
  if (parts.length) out.style = parts.join(";");
  for (const [k, css] of map) {
    const v = attrs[k];
    if (v) out[`data-bd-${k}`] = v;
    void css;
  }
  return out;
}
/** 单元格文字颜色：作用在单元格内全部文字，与底色/边框同构落库并导出 */
const cellTextColorAttrs = {
  fg: {
    default: null as string | null,
    parseHTML: (el: HTMLElement) => el.getAttribute("data-fg"),
    renderHTML: () => ({}),
  },
};

/** 用同一套属性扩展现有 cell/header 扩展，只在 HTML 标签上区分 td / th */
function makeCellNode(Base: typeof TableCell, tag: "td" | "th") {
  return Base.extend({
    addAttributes() {
      return { ...this.parent?.(), ...cellBgAttrs, ...cellBorderAttrs, ...cellTextColorAttrs };
    },
    renderHTML({ node, HTMLAttributes }) {
      const attrs = node.attrs as Record<string, string | null>;
      const border = cellBorderStyle({
        top: attrs.bdTop,
        right: attrs.bdRight,
        bottom: attrs.bdBottom,
        left: attrs.bdLeft,
      });
      const styles: string[] = [];
      if (attrs.bg) styles.push(`background-color:${attrs.bg}`);
      if (attrs.fg) styles.push(`color:${attrs.fg}`);
      if (border.style) styles.push(border.style);
      const merged: Record<string, unknown> = { ...HTMLAttributes, ...border };
      if (attrs.fg) merged["data-fg"] = attrs.fg;
      if (styles.length) merged.style = styles.join(";");
      else delete merged.style;
      return [tag, merged, 0];
    },
  });
}

const FillTableCell = makeCellNode(TableCell, "td");
const FillTableHeader = makeCellNode(TableHeader, "th");

/** 全选整张表时返回 {rows:true, cols:true}，用于统一调整行高与列宽 */
function wholeTableScope(editor: Editor | null): { rows: boolean; cols: boolean } | null {
  if (!editor || !(editor.state.selection instanceof CellSelection)) return null;
  try {
    const rect = selectedRect(editor.state);
    return {
      rows: rect.top === 0 && rect.bottom === rect.map.height,
      cols: rect.left === 0 && rect.right === rect.map.width,
    };
  } catch {
    return null;
  }
}
/** 当前光标所在 tableRow 设置行高（px；0/null 表示自动） */
export function setCurrentRowHeight(editor: Editor | null, value: number | null): boolean {
  if (!editor) return false;
  const { $from } = editor.state.selection;
  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth);
    if (node.type.name === "tableRow") {
      const height = value && value > 0 ? value : null;
      editor.view.dispatch(editor.state.tr.setNodeMarkup($from.before(depth), undefined, { ...node.attrs, height }));
      return true;
    }
  }
  return false;
}

/** 当前单元格列宽（TipTap 原生 colwidth 数组，导出器按首值读取） */
export function setCurrentColumnWidth(editor: Editor | null, value: number | null): boolean {
  if (!editor || !editor.isActive("table")) return false;
  const width = value && value > 0 ? [value] : null;
  return editor.commands.setCellAttribute("colwidth", width);
}

/** 整张表恢复自动列宽：清掉所有单元格的 colwidth */
export function autoColumnWidth(editor: Editor | null): boolean {
  if (!editor || !editor.isActive("table")) return false;
  const { state, view } = editor;
  const tr = state.tr;
  state.doc.descendants((node, pos) => {
    if (node.type.name === "tableCell" || node.type.name === "tableHeader") {
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, colwidth: null });
    }
  });
  if (!tr.docChanged) return true;
  view.dispatch(tr);
  return true;
}

/** 整张表恢复自动行高：清掉所有行高 */
export function autoRowHeight(editor: Editor | null): boolean {
  if (!editor || !editor.isActive("table")) return false;
  const { state, view } = editor;
  const tr = state.tr;
  state.doc.descendants((node, pos) => {
    if (node.type.name === "tableRow") {
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, height: null });
    }
  });
  if (!tr.docChanged) return true;
  view.dispatch(tr);
  return true;
}

const EditorImage = TiptapImage.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      imageKey: {
        default: null,
        parseHTML: (el) => el.getAttribute("data-image-key"),
        renderHTML: (attrs) => (attrs.imageKey ? { "data-image-key": attrs.imageKey } : {}),
      },
    };
  },
  addNodeView() {
    return ({ node }) => {
      const img = document.createElement("img");
      img.alt = String(node.attrs.alt ?? "");
      const key = node.attrs.imageKey as string | null;
      const src = String(node.attrs.src ?? "");
      let objectUrl: string | null = null;
      if (key) {
        // IPC 拿来的是临时 dataURL；解码成 blob: URL 再显示，DOM 里不长期挂着 Base64 字符串。
        // WebView2 里 fetch(dataURL) 会失败，所以手动 atob 解码。
        void readEditorImage(key)
          .then((url) => {
            const b64 = url.slice(url.indexOf(",") + 1);
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const mime = /^data:([^;]+)/.exec(url)?.[1] ?? "image/png";
            return new Blob([bytes], { type: mime });
          })
          .then((blob) => {
            objectUrl = URL.createObjectURL(blob);
            img.src = objectUrl;
          })
          .catch(() => { img.src = src; });
      } else {
        img.src = src;
      }
      return {
        dom: img,
        destroy: () => { if (objectUrl) URL.revokeObjectURL(objectUrl); },
      };
    };
  },
});

/** 图片粘贴/拖入：压缩长边到 1600、JPEG q0.85，落盘后插入 <img src=相对key>。
 *  文档不存 Base64（剪贴板条目多图时内存会爆）；落盘失败就跳过插入并提示。
 *  返回 true 表示已处理（阻止默认插入 base64）；false 交给 TipTap 默认行为。 */
export function handleImageFiles(
  files: FileList | null | undefined,
  getEditor: () => Editor | null,
  onError?: (message: string) => void,
): boolean {
  if (!files || !files.length) return false;
  const img = Array.from(files).find((f) => f.type.startsWith("image/"));
  if (!img) return false;
  const editor = getEditor();
  if (!editor) return false;
  // GIF 保留原格式，其余压到长边 1600
  const keepGif = img.type === "image/gif";
  const keepWebp = img.type === "image/webp";
  const reader = new FileReader();
  reader.onload = () => {
    const raw = String(reader.result ?? "");
    const finish = (dataUrl: string, ext: string) => {
      const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      saveEditorImage(b64, ext).then((key: string) => {
        editor.chain().focus().setImage({ src: key, imageKey: key, alt: "插图" } as unknown as { src: string }).run();
      }).catch(() => {
        // 落盘失败：不写 Base64 进文档，直接跳过插入并提示
        void api.logLine("[editor] image save failed, skip insert");
        onError?.("图片保存失败，未插入（文档不存 Base64）");
      });
    };
    if (keepGif || keepWebp || raw.length < 200_000) {
      finish(raw, keepGif ? "gif" : keepWebp ? "webp" : raw.startsWith("data:image/png") ? "png" : "jpg");
      return;
    }
    const image = new Image();
    image.onload = () => {
      const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(image.width * scale);
      canvas.height = Math.round(image.height * scale);
      canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
      finish(canvas.toDataURL(keepWebp ? "image/webp" : "image/jpeg", 0.85), keepWebp ? "webp" : "jpg");
    };
    image.onerror = () => finish(raw, "png");
    image.src = raw;
  };
  reader.readAsDataURL(img);
  return true;
}

export type RichEditorProps = {
  /** 初始 HTML；后续内容变化请通过 onReady 拿到的 editor 直接 setContent */
  initialHtml: string;
  placeholder?: string;
  className?: string;
  editable?: boolean;
  /** 编辑器实例就绪 / 销毁 */
  onReady?: (editor: Editor | null) => void;
  /** 内容变化（HTML） */
  onUpdate?: (html: string) => void;
  /** 选区变化，用于刷新工具栏 active 状态 */
  onSelectionUpdate?: () => void;
  /** Ctrl/⌘ + 点击链接的打开方式；不传则忽略 */
  onOpenUrl?: (url: string) => void;
  /** 点击已有公式时请求编辑：返回当前 LaTeX、节点位置、是否独立公式 */
  onEditMath?: (latex: string, pos: number, display: boolean) => void;
  /** 是否显示表格右键菜单 */
  tableMenu?: boolean;
  /** 图片落盘失败时的提示（不写 Base64 进文档） */
  onImageError?: (message: string) => void;
};

/**
 * 表格边缘「＋」的命中信息。
 * 一条线两侧各出一个「＋」（横线上下、竖线左右），点哪个方向就插到哪一侧，
 * 所以 hint 里带的是两个按钮，而不是单个坐标。
 */
type EdgeHint = {
  kind: "row" | "col";
  /**
   * 插入锚点单元格在 ProseMirror 文档里的起点位置（不是 DOM 引用）。
   * 悬停时仅修改光标样式就可能触发 ProseMirror 重建单元格 DOM，保存 HTMLElement
   * 会在点击「＋」时拿到已脱离文档的旧节点（rect 为 0、posAtDOM=-1）。
   */
  cellPos: number;
  /** 相对锚点单元格的插入方向：before / after —— 两个「＋」都插在同一条边界上 */
  place: "before" | "after";
  buttons: { side: "before" | "after"; left: number; top: number; title: string }[];
};

type MenuState = {  /** 视口坐标（portal 到 body 后以窗口为基准） */
  vx: number;
  vy: number;
  /** 菜单高度，用于判断靠近底部时向上翻转 */
  flipUp: boolean;
  pos: number | null;
  inTable: boolean;
  cellTag: string;
  /** 右键点在当前 CellSelection 内：结构命令直接按整个选区执行，不塌缩成单格 */
  keepSelection: boolean;
} | null;

/** 把文档里的任意位置收敛成「单元格起点位置」（cellAround 返回的 $cell.pos） */
function cellPosAtDocPos(editor: Editor, pos: number): number | null {
  try {
    const $pos = editor.state.doc.resolve(Math.max(0, Math.min(pos, editor.state.doc.content.size)));
    const $cell = cellAround($pos);
    return $cell ? $cell.pos : null;
  } catch {
    return null;
  }
}

/** 把光标/选区稳定放进某个单元格（cellPos 为单元格节点起点），不依赖 posAtDOM */
function focusCellPos(editor: Editor, cellPos: number): boolean {
  try {
    const doc = editor.state.doc;
    const inside = Math.max(0, Math.min(cellPos + 1, doc.content.size));
    const sel = TextSelection.near(doc.resolve(inside), 1);
    editor.view.dispatch(editor.state.tr.setSelection(sel));
    editor.view.focus();
    return true;
  } catch {
    return false;
  }
}

/**
 * 取 DOM 单元格对应的 ProseMirror 单元格起点位置。
 * 优先用视口坐标 posAtCoords（中心点 → 角落 → 底角），不再依赖 posAtDOM(cell, 0)：
 * 后者在空单元格 / 嵌套结构 / 合并单元格上容易返回边界位置或 -1，导致加号点错行列。
 */
function cellPosFromDom(editor: Editor, el: HTMLElement): number | null {
  try {
    const r = el.getBoundingClientRect();
    const probes: [number, number][] = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + Math.min(6, r.width / 4), r.top + Math.min(6, r.height / 4)],
      [r.right - Math.min(6, r.width / 4), r.bottom - Math.min(6, r.height / 4)],
    ];
    for (const [left, top] of probes) {
      const at = editor.view.posAtCoords({ left, top });
      if (!at) continue;
      const pos = cellPosAtDocPos(editor, at.pos);
      if (pos != null) return pos;
      if (at.inside >= 0) {
        const inner = cellPosAtDocPos(editor, at.inside);
        if (inner != null) return inner;
      }
    }
    // 最后兜底：DOM 位置也统一收敛到 cellAround
    const domPos = editor.view.posAtDOM(el, 0);
    return cellPosAtDocPos(editor, domPos);
  } catch {
    return null;
  }
}

/** 把 ProseMirror 的 CellSelection 转成可写剪贴板的 HTML / 纯文本 */
function selectionToClipboard(editor: Editor): { plain: string; html: string } | null {
  const sel = editor.state.selection;
  if (!(sel instanceof CellSelection)) return null;
  const table = editor.view.dom.querySelector("table");
  if (!table) return null;
  const rows = Array.from(table.querySelectorAll("tr"));
  const cells = rows.map((tr) =>
    Array.from(tr.querySelectorAll("th,td")).filter((td) => {
      const el = td as HTMLElement;
      return el.classList.contains("selectedCell") || el.getAttribute("data-selected") === "true";
    })
  );
  // ProseMirror 选区不一定给 DOM 加 class，退化用选区矩形计算
  if (!cells.some((r) => r.length)) {
    const map = (editor.state.selection as CellSelection).$from;
    void map;
    return null;
  }
  const plain = cells
    .map((r) => r.map((c) => (c.textContent ?? "").replace(/\s+/g, " ").trim()).join("\t"))
    .join("\n");
  const html = `<table>${cells
    .map((r) => `<tr>${r.map((c) => `<td>${c.innerHTML}</td>`).join("")}</tr>`)
    .join("")}</table>`;
  return { plain, html };
}

/**
 * 共用富文本编辑器：编辑条目与 OCR 结果窗口都用它。
 * - 真正的 ProseMirror 表格（行列选择、增删行列、合并拆分、表头切换）
 * - 表格右键菜单承载结构操作，不占主工具栏按钮
 */
export default function RichTextEditor({
  initialHtml,
  placeholder = "在此编辑内容…",
  className = "",
  editable = true,
  onReady,
  onUpdate,
  onSelectionUpdate,
  onOpenUrl,
  onEditMath,
  tableMenu = true,
  onImageError,
}: RichEditorProps) {
  const readyRef = useRef(onReady);
  const updateRef = useRef(onUpdate);
  const selectionRef = useRef(onSelectionUpdate);
  const urlRef = useRef(onOpenUrl);
  const mathClickRef = useRef(onEditMath);
  readyRef.current = onReady;
  updateRef.current = onUpdate;
  selectionRef.current = onSelectionUpdate;
  urlRef.current = onOpenUrl;
  mathClickRef.current = onEditMath;
  const imageErrorRef = useRef(onImageError);
  imageErrorRef.current = onImageError;
  const reportImageError = (message: string) => imageErrorRef.current?.(message);

  const [menu, setMenu] = useState<MenuState>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const editorRefCurrent = () => editorRef.current;

  const editor = useEditor({
    editable,
    extensions: [
      // 列表交给下面自定义的 Variant*（要带编号/符号样式属性），StarterKit 自带的关掉
      StarterKit.configure({ orderedList: false, bulletList: false }),
      VariantOrderedList,
      VariantBulletList,
      Underline,
      Link.configure({ openOnClick: false, autolink: true, HTMLAttributes: { title: "Ctrl+点击打开链接" } }),
      TextAlign.configure({ types: ["heading", "paragraph"] }),
      Placeholder.configure({ placeholder }),
      // 列宽拖拽用我们自己的（只改被抓的那一列、总宽跟着变、其它列保持原宽），
      // 所以关掉插件自带的 resizable 手柄；行高由下面的 startRowDrag 拖横线
      WrapTable.configure({ resizable: false, cellMinWidth: 42 }),
      HeightTableRow,
      FillTableHeader,
      FillTableCell,
      // 图片节点（v4 阶段 7）：src 存相对 key，导出时读回二进制
      EditorImage.configure({ allowBase64: true, inline: false }),
      // 公式编辑：LaTeX 存 data-latex，KaTeX 渲染；点击节点回调外层弹窗编辑。
      Mathematics.configure({
        katexOptions: { throwOnError: false, output: "htmlAndMathml" },
        inlineOptions: {
          onClick: (node: { attrs?: { latex?: string } }, pos: number) => {
            mathClickRef.current?.(String(node.attrs?.latex ?? ""), pos, false);
          },
        },
        blockOptions: {
          onClick: (node: { attrs?: { latex?: string } }, pos: number) => {
            mathClickRef.current?.(String(node.attrs?.latex ?? ""), pos, true);
          },
        },
      }),
    ],
    content: initialHtml || "<p></p>",
    editorProps: {
      attributes: { class: "editor-prosemirror rich-editor-prosemirror" },
      // 粘贴兜底：剥掉微信/Word 复制时混入的 CF_HTML 头，编辑器只留正文
      transformPastedHTML: (html) => stripClipboardHeader(html),
      transformPastedText: (text) => stripPlainHeader(text),
      handleClick: (_view, _pos, event) => {
        if (!(event instanceof MouseEvent) || event.button !== 0) return false;
        if (!(event.ctrlKey || event.metaKey)) return false;
        const target = event.target as HTMLElement | null;
        const anchor = target?.closest?.("a") as HTMLAnchorElement | null;
        const href = anchor?.getAttribute("href");
        if (!href || !urlRef.current) return false;
        event.preventDefault();
        urlRef.current(href);
        return true;
      },
      // 图片粘贴/拖入：落盘到 images 目录，文档只存相对 key（v4 第 9 节）
      handlePaste: (_view, event) => handleImageFiles(event.clipboardData?.files, editorRefCurrent, reportImageError),
      handleDrop: (_view, event, _slice, moved) => moved ? false : handleImageFiles((event as DragEvent).dataTransfer?.files, editorRefCurrent, reportImageError),
    },
    onUpdate: ({ editor: e }) => updateRef.current?.(e.getHTML()),
    onSelectionUpdate: () => selectionRef.current?.(),
  });

  useEffect(() => {
    editorRef.current = editor ?? null;
    readyRef.current?.(editor ?? null);
    return () => readyRef.current?.(null);
  }, [editor]);

  // 右键菜单：表格内给完整结构操作；表格外给“插入表格”
  const onContextMenu = useCallback(
    (ev: React.MouseEvent<HTMLDivElement>) => {
      if (!tableMenu || !editor || !editable) return;
      const target = ev.target as HTMLElement;
      const cell = target.closest("th,td") as HTMLElement | null;
      const inTable = !!cell && !!target.closest("table");
      ev.preventDefault();
      // 菜单 portal 到 window body，用视口坐标定位；靠近底部时向上翻转，避免被状态栏截断。
      const MENU_H = inTable ? 400 : 60;
      const flipUp = ev.clientY + MENU_H > window.innerHeight - 8;
      const pos = cell ? cellPosFromDom(editor, cell) : null;
      let keepSelection = false;
      const sel = editor.state.selection;
      if (cell && pos != null && sel instanceof CellSelection) {
        sel.forEachCell((node, cellPos) => {
          if (pos >= cellPos && pos < cellPos + node.nodeSize) keepSelection = true;
        });
      }
      setMenu({
        vx: ev.clientX,
        vy: flipUp ? ev.clientY - MENU_H + 8 : ev.clientY,
        flipUp,
        pos,
        inTable,
        cellTag: cell?.tagName.toLowerCase() ?? "",
        keepSelection,
      });
    },
    [editor, editable, tableMenu]
  );

  useEffect(() => {
    if (!menu) return;
    // 点击菜单内部不要关闭：用 contains 判断，避免捕获阶段在按钮 onClick 前就把菜单卸载。
    const close = (e: MouseEvent) => {
      const el = menuRef.current;
      if (el && e.target instanceof Node && el.contains(e.target)) return;
      setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(null); };
    window.addEventListener("mousedown", close, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", close, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menu]);

  /** 先把选区放到右键命中的单元格；若右键点在已有 CellSelection 内则保留整个选区 */
  const focusCell = useCallback(
    (keepSelection: boolean) => {
      if (!editor) return false;
      if (keepSelection && editor.state.selection instanceof CellSelection) return true;
      if (menu?.pos == null) return false;
      try {
        // menu.pos 是单元格节点起点；把选区稳定放进该单元格文字位置
        return focusCellPos(editor, menu.pos);
      } catch {
        return false;
      }
    },
    [editor, menu],
  );

  const runTable = useCallback(
    (fn: (e: Editor) => void) => {
      if (!editor) return;
      const keep = !!menu?.keepSelection && editor.state.selection instanceof CellSelection;
      if (!focusCell(keep)) return;
      fn(editor);
      setMenu(null);
    },
    [editor, menu, focusCell]
  );

  const selectCells = useCallback(
    (kind: "col" | "row" | "table") => {
      if (!editor || menu?.pos == null) return;
      try {
        const $pos = editor.state.doc.resolve(Math.min(menu.pos + 1, editor.state.doc.content.size));
        const cell = cellAround($pos);
        if (!cell) return;
        const sel =
          kind === "col"
            ? CellSelection.colSelection(cell)
            : kind === "row"
              ? CellSelection.rowSelection(cell)
              : new CellSelection(cell);
        editor.view.dispatch(editor.state.tr.setSelection(sel).scrollIntoView());
      } catch (e) {
        void api.logLine(`[rich-editor] select ${kind} fail: ${e}`);
      }
      setMenu(null);
    },
    [editor, menu]
  );

  const copyCells = useCallback(    (kind: "col" | "row") => {
      if (!editor || menu?.pos == null) return;
      try {
        const $pos = editor.state.doc.resolve(Math.min(menu.pos + 1, editor.state.doc.content.size));
        const cell = cellAround($pos);
        if (!cell) return;
        const sel = kind === "col" ? CellSelection.colSelection(cell) : CellSelection.rowSelection(cell);
        editor.view.dispatch(editor.state.tr.setSelection(sel).scrollIntoView());
        editor.view.focus();
        // WebView2 在用户手势里允许 execCommand 复制 ProseMirror 选区（HTML + TSV）
        document.execCommand("copy");
      } catch (e) {
        void api.logLine(`[rich-editor] copy ${kind} fail: ${e}`);
      }
      setMenu(null);
    },
    [editor, menu]
  );

  /* ---------- 表格「＋」：鼠标停在横线/竖线上就出现，点一下在该处插入一行/一列 ---------- */
  const [edge, setEdge] = useState<EdgeHint | null>(null);
  const edgeRef = useRef<EdgeHint | null>(null);
  edgeRef.current = edge;
  const edgeRaf = useRef(0);
  /** 拖拽行高/列宽期间锁住加号：绝不在拖尺寸时误插入行列 */
  const dragLockRef = useRef(false);
  const edgeHideTimer = useRef<number | null>(null);
  const cancelEdgeHide = useCallback(() => {
    if (edgeHideTimer.current != null) {
      window.clearTimeout(edgeHideTimer.current);
      edgeHideTimer.current = null;
    }
  }, []);
  const scheduleEdgeHide = useCallback(() => {
    cancelEdgeHide();
    edgeHideTimer.current = window.setTimeout(() => {
      edgeHideTimer.current = null;
      setEdge(null);
    }, 180);
  }, [cancelEdgeHide]);
  useEffect(() => cancelEdgeHide, [cancelEdgeHide]);
  /** 表格快捷选择条：全表按钮固定在左上角外侧，选行/选列跟随当前行/列定位 */
  type SelectBar = {
    allLeft: number; allTop: number;
    rowLeft: number; rowTop: number; rowPos: number | null;
    colLeft: number; colTop: number; colPos: number | null;
    firstPos: number | null; lastPos: number | null;
  };
  const [selectBar, setSelectBar] = useState<SelectBar | null>(null);
  const selectBarRef = useRef<SelectBar | null>(null);
  selectBarRef.current = selectBar;
  /** 选择按钮位于表格外侧：离开表格/经过加号时延时收起，给鼠标留出移动路径 */
  const selectBarHideTimer = useRef<number | null>(null);
  const cancelSelectBarHide = useCallback(() => {
    if (selectBarHideTimer.current != null) {
      window.clearTimeout(selectBarHideTimer.current);
      selectBarHideTimer.current = null;
    }
  }, []);
  const scheduleSelectBarHide = useCallback(() => {
    cancelSelectBarHide();
    selectBarHideTimer.current = window.setTimeout(() => {
      selectBarHideTimer.current = null;
      setSelectBar(null);
    }, 260);
  }, [cancelSelectBarHide]);
  useEffect(() => cancelSelectBarHide, [cancelSelectBarHide]);

  const updateSelectBar = useCallback((ev: React.MouseEvent<HTMLDivElement>) => {
    if (!editor || !editable) return;
    const host = hostRef.current;
    const t = ev.target as HTMLElement;
    // 鼠标进入选择按钮时保持不动；进入加号或正在显示加号时让位给加号
    if (t.closest?.(".rich-table-select-btn")) {
      cancelSelectBarHide();
      return;
    }
    if (t.closest?.(".rich-table-edge-btn")) {
      scheduleSelectBarHide();
      return;
    }
    const table = t.closest("table") as HTMLElement | null;
    if (!host || !table || !host.contains(table)) {
      scheduleSelectBarHide();
      return;
    }
    // 与加号互斥：贴近行/列边界（±10px）时让位给加号，单元格中部才显示选择按钮
    const edgeRows = Array.from(table.querySelectorAll("tr")) as HTMLElement[];
    const nearRowEdge = edgeRows.some((r) => {
      const rr = r.getBoundingClientRect();
      return Math.abs(ev.clientY - rr.top) <= 10 || Math.abs(ev.clientY - rr.bottom) <= 10;
    });
    const rowUnder = edgeRows.find((r) => {
      const rr = r.getBoundingClientRect();
      return ev.clientY >= rr.top && ev.clientY <= rr.bottom;
    }) ?? edgeRows[0];
    const nearColEdge = rowUnder
      ? Array.from(rowUnder.querySelectorAll("th,td")).some((c) => {
          const cr = c.getBoundingClientRect();
          return Math.abs(ev.clientX - cr.left) <= 10 || Math.abs(ev.clientX - cr.right) <= 10;
        })
      : false;
    if (nearRowEdge || nearColEdge) {
      scheduleSelectBarHide();
      return;
    }
    // 已回到单元格中部：主动收掉可能残留的加号，立即恢复选择按钮
    cancelEdgeHide();
    if (edgeRef.current) setEdge(null);
    cancelSelectBarHide();
    const tr = table.getBoundingClientRect();
    const cells = Array.from(table.querySelectorAll("th,td")) as HTMLElement[];
    const cell = t.closest("th,td") as HTMLElement | null;
    let rowPos: number | null = null;
    let rowTop = tr.top;
    let colLeft = tr.left;
    if (cell) {
      rowPos = cellPosFromDom(editor, cell);
      rowTop = (cell.closest("tr") ?? cell).getBoundingClientRect().top;
      colLeft = cell.getBoundingClientRect().left;
    }
    const allLeft = Math.max(4, tr.left - 28);
    const allTop = Math.max(4, tr.top - 28);
    const rowLeft = Math.max(4, tr.left - 28);
    let rowTopFinal = Math.max(4, rowTop + 1);
    let colLeftFinal = Math.max(4, colLeft + 1);
    const colTop = Math.max(4, tr.top - 28);
    // 贴近视口顶/左边缘被 clamp 后，保证全表 / 行 / 列按钮仍保持至少 26px 间距，绝不重叠
    if (Math.abs(rowLeft - allLeft) < 24 && Math.abs(rowTopFinal - allTop) < 26) {
      rowTopFinal = allTop + 26;
    }
    if (Math.abs(colTop - allTop) < 24 && Math.abs(colLeftFinal - allLeft) < 26) {
      colLeftFinal = allLeft + 26;
    }
    const next: SelectBar = {
      allLeft,
      allTop,
      rowLeft,
      rowTop: rowTopFinal,
      rowPos,
      colLeft: colLeftFinal,
      colTop,
      colPos: rowPos,
      firstPos: cells.length ? cellPosFromDom(editor, cells[0]) : null,
      lastPos: cells.length ? cellPosFromDom(editor, cells[cells.length - 1]) : null,
    };
    if (JSON.stringify(selectBarRef.current) !== JSON.stringify(next)) setSelectBar(next);
  }, [editor, editable, cancelSelectBarHide, scheduleSelectBarHide]);

  const applyTableSelect = useCallback((kind: "all" | "row" | "col") => {
    if (!editor) return;
    const bar = selectBarRef.current;
    if (!bar) return;
    const doc = editor.state.doc;
    // CellSelection 要求 $anchorCell 指向单元格节点本身（pointsAtCell），不能 +1 进到单元格内部
    const resolveCell = (pos: number | null) =>
      pos == null ? null : doc.resolve(Math.min(pos, doc.content.size));
    let sel: CellSelection | null = null;
    if (kind === "all") {
      const a = resolveCell(bar.firstPos);
      const b = resolveCell(bar.lastPos);
      if (a && b) sel = new CellSelection(a, b);
    } else {
      const $cell = resolveCell(kind === "row" ? bar.rowPos : bar.colPos);
      if ($cell) sel = kind === "row" ? CellSelection.rowSelection($cell) : CellSelection.colSelection($cell);
    }
    if (!sel) return;
    editor.view.dispatch(editor.state.tr.setSelection(sel));
    editor.view.focus();
  }, [editor]);

  /** 光标反馈写在宿主 data 属性上（CSS 生效），绝不改 ProseMirror 管理的单元格内联样式 */
  const setHoverCursor = useCallback((kind: "col" | "row" | null) => {
    const host = hostRef.current;
    if (!host) return;
    if (kind) host.dataset.edgeCursor = kind;
    else delete host.dataset.edgeCursor;
  }, []);
  /** 正在拖行高的目标（就地监听，不再用 ref 中转） */
  /**
   * 正在拖列宽的目标。
   * 口径（用户勾定）：只改这一列的宽度，其它列保持原宽，表格总宽跟着变；
   * 所以拖之前先把所有列宽冻结成 px，拖的时候只动被抓的那一列。
   */
  const colDragRef = useRef<{
    table: HTMLElement;
    /** 每一列的单元格（按列序号） */
    cols: HTMLElement[][];
    col: number;
    startX: number;
    startW: number;
    widths: number[];
    /** 表格自带的 <colgroup><col>：固定布局下真正决定列宽的是它们 */
    colEls: HTMLElement[];
    /** 全选整表：所有列统一跟随同一个宽度 */
    uniform: boolean;
  } | null>(null);
  const releaseDragLock = useCallback(() => {
    window.setTimeout(() => { dragLockRef.current = false; }, 120);
  }, []);

  const applyEdge = useCallback((_side: "before" | "after") => {
    const hint = edgeRef.current;
    if (!editor || !hint || dragLockRef.current) return;
    try {
      // 不依赖 DOM 引用（悬停改光标会让 ProseMirror 重建单元格 DOM）：
      // 悬停时已解析出单元格在文档里的真实起点，这里直接使用。
      const cellPos = hint.cellPos;
      if (!Number.isFinite(cellPos)) throw new Error("cell pos not found");
      // 把光标稳定放进锚点单元格，再按边界插行/列
      if (!focusCellPos(editor, cellPos)) throw new Error("focus cell failed");
      const ok =
        hint.kind === "row"
          ? hint.place === "before"
            ? editor.chain().focus().addRowBefore().run()
            : editor.chain().focus().addRowAfter().run()
          : hint.place === "before"
            ? editor.chain().focus().addColumnBefore().run()
            : editor.chain().focus().addColumnAfter().run();
      if (!ok) void api.logLine(`[rich-editor] edge insert refused kind=${hint.kind} place=${hint.place}`);
    } catch (e) {
      void api.logLine(`[rich-editor] edge insert fail: ${e}`);
    }
    setEdge(null);
  }, [editor]);

  const trackEdge = useCallback((ev: React.MouseEvent<HTMLDivElement>) => {
    const host = hostRef.current;
    if (!host || !editor || !editable) return;
    if (dragLockRef.current || document.body.classList.contains("rich-row-resizing") || document.body.classList.contains("rich-col-resizing")) {
      setHoverCursor(null);
      if (edgeRef.current) setEdge(null);
      return;
    }
    if (edgeRaf.current) return;
    edgeRaf.current = requestAnimationFrame(() => { edgeRaf.current = 0; });
    const target = ev.target as HTMLElement;
    // 手指停在「＋」上时保持不动，点下去才生效
    if (target.closest(".rich-table-edge-btn")) {
      cancelEdgeHide();
      return;
    }
    // 鼠标在选择按钮上时不弹加号，两套浮层互斥
    if (target.closest(".rich-table-select-btn")) {
      scheduleEdgeHide();
      return;
    }
    const table = target.closest("table") as HTMLElement | null;
    if (!table || !host.contains(table)) {
      setHoverCursor(null);
      if (edgeRef.current) scheduleEdgeHide();
      return;
    }
    const hostRect = host.getBoundingClientRect();
    const rows = Array.from(table.querySelectorAll("tr")) as HTMLElement[];
    if (!rows.length) return;
    const THRESH = 10;
    const BTN = 18;
    /* 两个「＋」离线的距离：宽于拖拽容差（6px），按住线拖动尺寸时不会被按钮接走事件 */
    const GAP = 14;

    // 竖线（插入列）：看光标所在那一排单元格的左右边界；两个「＋」左右分列，贴着鼠标所在高度
    const rowUnder = rows.find((r) => {
      const rr = r.getBoundingClientRect();
      return ev.clientY >= rr.top - THRESH && ev.clientY <= rr.bottom + THRESH;
    }) ?? rows[0];
    const cells = Array.from(rowUnder.querySelectorAll("th,td")) as HTMLElement[];
    let best: { dist: number; hint: EdgeHint } | null = null;
    const clampX = (n: number) => Math.max(2, Math.min(n, hostRect.width - BTN - 2));
    const clampY = (n: number) => Math.max(2, Math.min(n, hostRect.height - BTN - 2));
    const colHint = (cell: HTMLElement, lineX: number, place: "before" | "after"): EdgeHint | null => {
      // 悬停当下就解析单元格文档位置，不能留 DOM 引用到点击时再用（会被重建）
      const cellPos = cellPosFromDom(editor, cell);
      if (cellPos == null) return null;
      return {
        kind: "col",
        cellPos,
        place,
        buttons: [
          { side: "before", left: clampX(lineX - hostRect.left - BTN - GAP), top: clampY(ev.clientY - hostRect.top - BTN / 2), title: "在此处插入一列" },
          { side: "after", left: clampX(lineX - hostRect.left + GAP), top: clampY(ev.clientY - hostRect.top - BTN / 2), title: "在此处插入一列" },
        ],
      };
    };
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      const cr = cell.getBoundingClientRect();
      // 每条竖线左侧的格子就是这条边界的「after 锚点 / 下一格 before」，
      // 统一用 boundary 右侧格子的 before（左外框）或左侧格子的 after：
      const d = Math.abs(ev.clientX - cr.left);
      if (d <= THRESH && (!best || d < best.dist)) {
        const hint = colHint(cell, cr.left, "before");
        if (hint) best = { dist: d, hint };
      }
    }
    const lastCell = cells[cells.length - 1];
    if (lastCell) {
      const cr = lastCell.getBoundingClientRect();
      const d = Math.abs(ev.clientX - cr.right);
      if (d <= THRESH && (!best || d < best.dist)) {
        const hint = colHint(lastCell, cr.right, "after");
        if (hint) best = { dist: d, hint };
      }
    }

    // 横线（插入行）：每一排的上边界 + 最后一排下边界；anchor 一律取该边界下方那一排的首格，
    // before = 插到该排上方（即边界本身），最后一排下边界用 after。
    for (let i = 0; i < rows.length; i++) {
      const rr = rows[i].getBoundingClientRect();
      const firstCell = rows[i].querySelector("th,td") as HTMLElement | null;
      if (!firstCell) continue;
      const firstPos = cellPosFromDom(editor, firstCell);
      if (firstPos == null) continue;
      const lines: { y: number; place: "before" | "after" }[] = [{ y: rr.top, place: "before" }];
      if (i === rows.length - 1) lines.push({ y: rr.bottom, place: "after" });
      for (const line of lines) {
        const d = Math.abs(ev.clientY - line.y);
        if (d > THRESH || (best && d >= best.dist)) continue;
        // 两个「＋」上下分列，且贴着鼠标所在横向位置（不再固定挂在表格左边框）
        const left = clampX(ev.clientX - hostRect.left - BTN / 2);
        best = {
          dist: d,
          hint: {
            kind: "row",
            cellPos: firstPos,
            place: line.place,
            buttons: [
              { side: "before", left, top: clampY(line.y - hostRect.top - BTN - GAP), title: "在此处插入一行" },
              { side: "after", left, top: clampY(line.y - hostRect.top + GAP), title: "在此处插入一行" },
            ],
          },
        };
      }
    }
    const next = best ? best.hint : null;
    const prev = edgeRef.current;
    // 光标反馈跟着命中结果走：竖线→左右箭头，横线→上下箭头，离开线立刻恢复
    setHoverCursor(next ? next.kind : null);
    if (!next) {
      if (prev) scheduleEdgeHide();
      return;
    }
    cancelEdgeHide();
    scheduleSelectBarHide();
    if (prev && prev.kind === next.kind && prev.cellPos === next.cellPos && prev.place === next.place) {
      const same = prev.buttons.every((b, i) => {
        const n = next.buttons[i];
        return n && n.side === b.side && Math.abs(b.left - n.left) < 1 && Math.abs(b.top - n.top) < 1;
      });
      if (same) return;
    }
    setEdge(next);
  }, [editor, editable, setHoverCursor, cancelEdgeHide, scheduleEdgeHide]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // 滚动/窗口尺寸变化后坐标失效，直接收掉
    const hide = () => { cancelEdgeHide(); setHoverCursor(null); setEdge(null); scheduleSelectBarHide(); };
    host.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      host.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [cancelEdgeHide, setHoverCursor, scheduleSelectBarHide]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // 悬停在横线上 → 上下箭头；悬停在竖线上 → 左右箭头（用户要求拖拽前就有形状反馈）
    host.classList.toggle("is-row-resize", !!edge && edge.kind === "row");
    host.classList.toggle("is-col-resize", !!edge && edge.kind === "col");
  }, [edge]);

  /* 表格宽度策略的判定：只有用户手动拖过列宽（单元格带 colwidth）才标记为“按用户宽度”，
     新建表保持 .is-col-sized 缺席 → 铺满编辑区。 */
  useEffect(() => {
    if (!editor) return;
    const mark = () => {
      const root = editor.view.dom as HTMLElement;
      root.querySelectorAll("table").forEach((t) => {
        const sized = !!t.querySelector("td[colwidth], th[colwidth]");
        (t as HTMLElement).classList.toggle("is-col-sized", sized);
      });
    };
    mark();
    editor.on("update", mark);
    editor.on("create", mark);
    return () => {
      editor.off("update", mark);
      editor.off("create", mark);
    };
  }, [editor]);

  /* ---------- 行高拖拽：鼠标停在表格横线上直接拖，改上面那一排的高度 ---------- */
  /* ---------- 列宽拖拽：鼠标停在竖线上直接拖，只改左边那一列，总宽跟着变 ---------- */
  const commitColWidths = useCallback(
    (table: HTMLElement, widths: number[]) => {
      if (!editor) return;
      try {
        const view = editor.view;
        const pos = view.posAtDOM(table, 0);
        const $pos = view.state.doc.resolve(pos);
        let depth = $pos.depth;
        while (depth > 0 && $pos.node(depth).type.name !== "table") depth--;
        if (depth <= 0) return;
        const tableNode = $pos.node(depth);
        const tablePos = $pos.before(depth);
        const tr = view.state.tr;
        tableNode.forEach((row, rowOffset) => {
          if (row.type.name !== "tableRow") return;
          let col = 0;
          let cellOffset = 0;
          row.forEach((cell) => {
            const span = Number(cell.attrs.colspan) || 1;
            const slice = widths.slice(col, col + span).filter((w) => w > 0);
            if (slice.length) {
              const cellPos = tablePos + 1 + rowOffset + 1 + cellOffset;
              tr.setNodeMarkup(cellPos, undefined, { ...cell.attrs, colwidth: slice });
            }
            col += span;
            cellOffset += cell.nodeSize;
          });
        });
        if (tr.docChanged) view.dispatch(tr);
      } catch (e) {
        void api.logLine(`[rich-editor] col width fail: ${String(e)}`);
      }
    },
    [editor]
  );

  useEffect(() => {
    if (!editor || !editable) return;
    const onMove = (ev: MouseEvent) => {
      const drag = colDragRef.current;
      if (!drag) return;
      const next = Math.max(42, Math.round(drag.startW + (ev.clientX - drag.startX)));
      if (drag.uniform) {
        drag.widths.fill(next);
        if (drag.colEls.length === drag.widths.length) {
          drag.colEls.forEach((c) => { c.style.width = `${next}px`; });
        } else {
          drag.cols.forEach((col) => col.forEach((cell) => {
            cell.style.width = `${next}px`;
            cell.style.minWidth = `${next}px`;
          }));
        }
      } else {
        drag.widths[drag.col] = next;
        // 固定布局下以 <col> 为准，只改被抓的那一列；没有 colgroup 才退回单元格内联宽度
        if (drag.colEls.length === drag.widths.length) {
          drag.colEls[drag.col].style.width = `${next}px`;
        } else {
          for (const cell of drag.cols[drag.col] ?? []) {
            cell.style.width = `${next}px`;
            cell.style.minWidth = `${next}px`;
          }
        }
      }
      drag.table.style.width = `${drag.widths.reduce((a, b) => a + b, 0)}px`;
      ev.preventDefault();
    };
    const onUp = () => {
      const drag = colDragRef.current;
      colDragRef.current = null;
      document.body.classList.remove("rich-col-resizing");
      releaseDragLock();
      if (!drag) return;
      const { table, widths, colEls } = drag;
      // 拖拽期的临时内联宽度清掉，最终宽度交给 colwidth 属性（.is-col-sized 用它排版）
      table.style.width = "";
      table.style.tableLayout = "";
      colEls.forEach((c) => {
        c.style.width = "";
      });
      table.querySelectorAll<HTMLElement>("th,td").forEach((c) => {
        c.style.width = "";
        c.style.minWidth = "";
      });
      commitColWidths(table, widths);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [editor, editable, commitColWidths, releaseDragLock]);

  /* ---------- 行高落库：走 ProseMirror 事务写 tableRow.height ----------
     不写 DOM style 做预览：ProseMirror 的 DOMObserver 会把未受管理的 style 清掉，
     直接 dispatch 才能所见即所得，并与导出链路的 data-row-height 实时一致。 */
  const resolveRowPositions = useCallback((trs: HTMLElement[]): number[] => {
    if (!editor) return [];
    const view = editor.view;
    const out: number[] = [];
    for (const rowEl of trs) {
      const firstCell = rowEl.querySelector("th,td") as HTMLElement | null;
      const pos = firstCell ? cellPosFromDom(editor, firstCell) : null;
      if (pos == null) continue;
      const $pos = view.state.doc.resolve(Math.min(pos + 1, view.state.doc.content.size));
      for (let depth = $pos.depth; depth > 0; depth--) {
        if ($pos.node(depth).type.name === "tableRow") {
          out.push($pos.before(depth));
          break;
        }
      }
    }
    return out;
  }, [editor]);

  const setRowHeights = useCallback((positions: number[], height: number) => {
    if (!editor || !positions.length) return;
    try {
      const view = editor.view;
      const pmTr = view.state.tr;
      for (const pos of positions) {
        const node = pmTr.doc.nodeAt(pos);
        if (!node) continue;
        pmTr.setNodeMarkup(pos, undefined, { ...node.attrs, height });
      }
      if (pmTr.docChanged) view.dispatch(pmTr);
    } catch (e) {
      void api.logLine(`[rich-editor] row height fail: ${String(e)}`);
    }
  }, [editor]);

  const startRowDrag = (ev: React.MouseEvent<HTMLDivElement>) => {
    if (!editable || ev.button !== 0) return;
    const host = hostRef.current;
    const target = ev.target as HTMLElement;
    if (!host) return;
    /* 加号按钮点击优先：拖拽捕获绝不抢它的 mousedown/click（否则点「＋」会先被当成拖行高）。
       横线/竖线拖拽只在真正按在线附近且不在按钮上时启动。 */
    if (target.closest(".rich-table-edge-btn")) return;
    const table = target.closest("table") as HTMLElement | null;
    if (!table || !host.contains(table)) return;
    const rows = Array.from(table.querySelectorAll("tr")) as HTMLElement[];
    const TOL = 6;
    const scope = wholeTableScope(editor);
    let picked: { tr: HTMLElement; y: number; dist: number } | null = null;
    for (const tr of rows) {
      const r = tr.getBoundingClientRect();
      const d = Math.abs(ev.clientY - r.bottom);
      if (d <= TOL && (!picked || d < picked.dist)) picked = { tr, y: ev.clientY, dist: d };
    }
    if (!picked) {
      /* 没抓到横线 → 试竖线：抓的是某一列单元格的右边界，拖它就改这一列，
         其它列宽冻结不动，总宽跟着变（用户勾定的口径）。 */
      const rowUnder =
        rows.find((r) => {
          const rr = r.getBoundingClientRect();
          return ev.clientY >= rr.top && ev.clientY <= rr.bottom;
        }) ?? null;
      const rowCells = rowUnder
        ? (Array.from(rowUnder.querySelectorAll("th,td")) as HTMLElement[])
        : [];
      const simple =
        rowCells.length > 0 &&
        rowCells.every((c) => (Number(c.getAttribute("colspan")) || 1) === 1) &&
        rows.every((r) => r.querySelectorAll("th,td").length === rowCells.length);
      if (simple) {
        let col = -1;
        let dist = TOL + 1;
        rowCells.forEach((c, i) => {
          const d = Math.abs(ev.clientX - c.getBoundingClientRect().right);
          if (d <= TOL && d < dist) {
            dist = d;
            col = i;
          }
        });
        if (col >= 0) {
          const cols: HTMLElement[][] = rowCells.map(() => []);
          for (const r of rows) {
            const cells = Array.from(r.querySelectorAll("th,td")) as HTMLElement[];
            cells.forEach((c, i) => cols[i]?.push(c));
          }
          const widths = rowCells.map((c) => Math.round(c.getBoundingClientRect().width));
          // 先转成固定布局再冻结：拖动过程就是最终效果（所见即所得）
          table.classList.add("is-col-sized");
          table.style.tableLayout = "fixed";
          const colEls = Array.from(table.querySelectorAll("colgroup col")) as HTMLElement[];
          // 先冻结：所有列写成 px，拖一列不会把别的列挤动
          const sum = widths.reduce((a, b) => a + b, 0);
          table.style.width = `${sum}px`;
          if (colEls.length === widths.length) {
            colEls.forEach((c, i) => {
              c.style.width = `${widths[i]}px`;
            });
          }
          cols.forEach((cells, i) => {
            for (const c of cells) {
              c.style.width = `${widths[i]}px`;
              c.style.minWidth = `${widths[i]}px`;
            }
          });
          ev.preventDefault();
          ev.stopPropagation();
          cancelEdgeHide();
          setEdge(null);
          dragLockRef.current = true;
          colDragRef.current = {
            table,
            cols,
            col,
            startX: ev.clientX,
            startW: widths[col],
            widths,
            colEls,
            uniform: !!scope?.cols,
          };
          document.body.classList.add("rich-col-resizing");
          return;
        }
      }
    }
    if (!picked) return;
    ev.preventDefault();
    ev.stopPropagation();
    cancelEdgeHide();
    setEdge(null);
    /* 行高拖拽就地起监听：直接走 ProseMirror 事务写 height，
       拖动过程所见即所得，松手落库。全选整表时所有行统一跟随拖出的高度。 */
    const tr = picked.tr;
    const targetRows = scope?.rows ? rows : [tr];
    const rowPositions = resolveRowPositions(targetRows);
    if (!rowPositions.length) return;
    dragLockRef.current = true;
    const startY = picked.y;
    const startH = tr.getBoundingClientRect().height;
    let last = Math.round(startH);
    const move = (e2: MouseEvent) => {
      const next = Math.max(24, Math.round(startH + (e2.clientY - startY)));
      last = next;
      setRowHeights(rowPositions, next);
      e2.preventDefault();
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("rich-row-resizing");
      releaseDragLock();
      setRowHeights(rowPositions, last);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    document.body.classList.add("rich-row-resizing");
  };

  const menuItem = (label: string, onClick: () => void, hint?: string) => (    <button
      key={label}
      type="button"
      title={hint}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {label}
    </button>
  );

  return (
    <>
      <div
        ref={hostRef}
        className={`rich-editor-host ${className}`}
        onContextMenu={onContextMenu}
        onMouseMove={(ev) => { trackEdge(ev); updateSelectBar(ev); }}
        onMouseLeave={() => {
          cancelEdgeHide();
          setHoverCursor(null);
          setEdge(null);
          scheduleSelectBarHide();
        }}
        onMouseDownCapture={startRowDrag}
      >
        <EditorContent editor={editor} />
        {/* 表格快捷选择：全表固定在左上角外侧，选行/选列贴着对应的行与列；SVG 符号、延时收起 */}
        {editable && selectBar && (
          <>
            <button
              type="button"
              className="rich-table-select-btn is-all"
              style={{ position: "fixed", left: selectBar.allLeft, top: selectBar.allTop }}
              title="选中整个表格的所有单元格"
              aria-label="选中整个表格的所有单元格"
              onMouseEnter={cancelSelectBarHide}
              onMouseLeave={scheduleSelectBarHide}
              onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
              onClick={() => applyTableSelect("all")}
            ><TableSelectGlyph kind="all" /></button>
            {selectBar.rowPos != null && (
              <button
                type="button"
                className="rich-table-select-btn is-row"
                style={{ position: "fixed", left: selectBar.rowLeft, top: selectBar.rowTop }}
                title="选中当前行"
                aria-label="选中当前行"
                onMouseEnter={cancelSelectBarHide}
                onMouseLeave={scheduleSelectBarHide}
                onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
                onClick={() => applyTableSelect("row")}
              ><TableSelectGlyph kind="row" /></button>
            )}
            {selectBar.colPos != null && (
              <button
                type="button"
                className="rich-table-select-btn is-col"
                style={{ position: "fixed", left: selectBar.colLeft, top: selectBar.colTop }}
                title="选中当前列"
                aria-label="选中当前列"
                onMouseEnter={cancelSelectBarHide}
                onMouseLeave={scheduleSelectBarHide}
                onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
                onClick={() => applyTableSelect("col")}
              ><TableSelectGlyph kind="col" /></button>
            )}
          </>
        )}
        {edge && edge.buttons.map((b) => (
          <button
            key={b.side}
            type="button"
            className="rich-table-edge-btn"
            style={{ left: b.left, top: b.top }}
            title={b.title}
            aria-label={b.title}
            onMouseEnter={cancelEdgeHide}
            onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
            onClick={() => applyEdge(b.side)}
          >
            <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth={2.4} strokeLinecap="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
        ))}
      </div>
      {menu && createPortal(
        <div
          ref={menuRef}
          className="rich-table-menu"
          style={{ left: Math.max(4, menu.vx), top: Math.max(4, menu.vy) }}
        >
          {menu.inTable ? (
            <>
              {menuItem("选择整列", () => selectCells("col"), "选中后可直接 Ctrl+C")}
              {menuItem("选择整行", () => selectCells("row"), "选中后可直接 Ctrl+C")}
              {menuItem("选择整个表格", () => selectCells("table"))}
              {menuItem("复制整列", () => copyCells("col"))}
              {menuItem("复制整行", () => copyCells("row"))}
              <span className="rich-table-menu-sep" />
              {menuItem("左侧插入列", () => runTable((e) => { e.chain().focus().addColumnBefore().run(); }))}
              {menuItem("右侧插入列", () => runTable((e) => { e.chain().focus().addColumnAfter().run(); }))}
              {menuItem("删除本列", () => runTable((e) => { e.chain().focus().deleteColumn().run(); }))}
              <span className="rich-table-menu-sep" />
              {menuItem("上方插入行", () => runTable((e) => { e.chain().focus().addRowBefore().run(); }))}
              {menuItem("下方插入行", () => runTable((e) => { e.chain().focus().addRowAfter().run(); }))}
              {menuItem("删除本行", () => runTable((e) => { e.chain().focus().deleteRow().run(); }))}
              <span className="rich-table-menu-sep" />
              {menuItem("合并单元格", () => runTable((e) => { e.chain().focus().mergeCells().run(); }))}
              {menuItem("拆分单元格", () => runTable((e) => { e.chain().focus().splitCell().run(); }))}
              {/* 边框与底色不在这里：入口只在表格工具栏（rich-toolbar 的 TableStyleMenu） */}
            </>
          ) : (
            menuItem("插入表格", () => {
              editor?.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
              setMenu(null);
            })
          )}
        </div>,
        document.body
      )}
    </>
  );
}

export { selectionToClipboard };
