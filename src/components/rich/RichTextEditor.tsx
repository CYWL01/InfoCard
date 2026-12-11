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
import { Mathematics } from "@tiptap/extension-mathematics";
import TiptapImage from "@tiptap/extension-image";
import { CellSelection, cellAround } from "@tiptap/pm/tables";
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

type MenuState = {
  /** 视口坐标（portal 到 body 后以窗口为基准） */
  vx: number;
  vy: number;
  /** 菜单高度，用于判断靠近底部时向上翻转 */
  flipUp: boolean;
  pos: number | null;
  inTable: boolean;
  cellTag: string;
} | null;

/** 取右键命中单元格在 ProseMirror 文档中的起点位置 */
function cellPosFromDom(editor: Editor, el: HTMLElement): number | null {
  try {
    return editor.view.posAtDOM(el, 0);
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
      StarterKit,
      Underline,
      Link.configure({ openOnClick: false, autolink: true, HTMLAttributes: { title: "Ctrl+点击打开链接" } }),
      TextAlign.configure({ types: ["heading", "paragraph"] }),
      Placeholder.configure({ placeholder }),
      Table.configure({ resizable: true, lastColumnResizable: false }),
      HeightTableRow,
      TableHeader,
      TableCell,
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
      setMenu({
        vx: ev.clientX,
        vy: flipUp ? ev.clientY - MENU_H + 8 : ev.clientY,
        flipUp,
        pos: cell ? cellPosFromDom(editor, cell) : null,
        inTable,
        cellTag: cell?.tagName.toLowerCase() ?? "",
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

  /** 先把选区放到右键命中的单元格，再执行命令 */
  const focusCell = useCallback(() => {
    if (!editor || menu?.pos == null) return false;
    try {
      editor.commands.setTextSelection(menu.pos);
      return true;
    } catch {
      return false;
    }
  }, [editor, menu]);

  const runTable = useCallback(
    (fn: (e: Editor) => void) => {
      if (!editor || !focusCell()) return;
      fn(editor);
      setMenu(null);
    },
    [editor, focusCell]
  );

  const selectCells = useCallback(
    (kind: "col" | "row" | "table") => {
      if (!editor || menu?.pos == null) return;
      try {
        const $pos = editor.state.doc.resolve(menu.pos);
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

  const copyCells = useCallback(
    (kind: "col" | "row") => {
      if (!editor || menu?.pos == null) return;
      try {
        const $pos = editor.state.doc.resolve(menu.pos);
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

  const menuItem = (label: string, onClick: () => void, hint?: string) => (
    <button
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
      <div ref={hostRef} className={`rich-editor-host ${className}`} onContextMenu={onContextMenu}>
        <EditorContent editor={editor} />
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
              {menuItem("设置行高…", () => runTable((e) => {
                const attrs = e.getAttributes("tableRow");
                const current = Number(attrs.height) || 0;
                const raw = window.prompt("行高（像素，0 或留空表示自动）", String(current || ""));
                if (raw === null) return;
                const n = Math.max(0, Math.min(400, Number(raw) || 0));
                setCurrentRowHeight(e, n || null);
              }), "设置当前行的高度，0 表示自动")}
              {menuItem("设置列宽…", () => runTable((e) => {
                const attrs = e.getAttributes("tableCell");
                const list = Array.isArray(attrs.colwidth) ? attrs.colwidth : [];
                const current = Math.round(Number(list[0]) || 0);
                const raw = window.prompt("列宽（像素，0 或留空表示自动）", String(current || ""));
                if (raw === null) return;
                const n = Math.max(0, Math.min(1200, Number(raw) || 0));
                setCurrentColumnWidth(e, n || null);
              }), "设置当前单元格所在列的宽度，0 表示自动")}
              <span className="rich-table-menu-sep" />
              {menuItem("合并单元格", () => runTable((e) => { e.chain().focus().mergeCells().run(); }))}
              {menuItem("拆分单元格", () => runTable((e) => { e.chain().focus().splitCell().run(); }))}
              {menuItem("切换表头行", () => runTable((e) => { e.chain().focus().toggleHeaderRow().run(); }))}
              {menuItem("切换表头列", () => runTable((e) => { e.chain().focus().toggleHeaderColumn().run(); }))}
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
