/**
 * MathLive 所见即所得公式输入框（MIT 许可，开源可商用）。
 *
 * 用户直接在公式上点选、填写分式/根号/上下标/求和，无需懂 LaTeX；
 * 内部自动维护 LaTeX 源码，与 KaTeX 预览、Word OMML、Markdown $$ 全链路兼容。
 * 用 ref 命令式操作 Web Component，规避 React 18 对自定义元素属性的兼容问题。
 */
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { MathfieldElement } from "mathlive";
import "mathlive/static.css";

export type MathGridCommand = "addRowAfter" | "removeRow" | "addColumnAfter" | "removeColumn";

export interface MathFieldHandle {
  /** 当前 LaTeX 源码 */
  getValue: () => string;
  /** 设置 LaTeX 源码（编辑已有公式时回填） */
  setValue: (latex: string) => void;
  /** 在光标处插入模板 LaTeX */
  insert: (latex: string) => void;
  /** 执行 MathLive 内置命令（如 addRowAfter/removeRow/addColumnAfter/removeColumn） */
  execCommand: (cmd: MathGridCommand) => boolean;
  /** 聚焦输入框 */
  focus: () => void;
  /** 切换 MathLive 虚拟键盘（屏幕键盘） */
  toggleVirtualKeyboard: () => void;
  /** 隐藏虚拟键盘 */
  hideVirtualKeyboard: () => void;
}

interface Props {
  initialValue: string;
  onChange: (latex: string) => void;
}

type VkKeycap = { label?: string; latex: string; class?: string; tooltip?: string; aside?: string };
type VkLayout = { label: string; tooltip?: string; rows: VkKeycap[][] };
type VirtualKeyboardLike = {
  visible: boolean;
  show: () => void;
  hide: () => void;
  layouts: unknown;
};

/* 结构键的键面：图形示意 + 中文名，两样都有（用户要求「不能只是文字，要文字和展示都有」）。
   键盘渲染在 MathLive 的 shadow DOM 里，外部 CSS 进不去，所以图形一律用内联 SVG + 内联样式。 */
const G = (body: string) =>
  `<svg width="18" height="13" viewBox="0 0 18 13" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" style="display:block">${body}</svg>`;
const BOX = (x: number, y: number, w: number, h: number, op = 0.85) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="1.2" fill="currentColor" fill-opacity="${op}" stroke="none"/>`;

const GLYPH = {
  frac: G(`<rect x="4" y="1" width="10" height="4" rx="1" fill="currentColor" fill-opacity=".85" stroke="none"/><path d="M2 6.5h14"/><rect x="4" y="8" width="10" height="4" rx="1" fill="currentColor" fill-opacity=".85" stroke="none"/>`),
  sqrt: G(`<path d="M1 7l2.5 4L8 1"/><path d="M8 1h9" /><rect x="8.5" y="4" width="7" height="6" rx="1" fill="currentColor" fill-opacity=".8" stroke="none"/>`),
  rootn: G(`<path d="M1 8l2.2 3.5L7 4"/><path d="M7 4h10"/><rect x="7.5" y="6.5" width="6" height="4" rx="1" fill="currentColor" fill-opacity=".8" stroke="none"/><path d="M9.5 1.5h2.5"/>`),
  sup: G(`${BOX(1, 5, 9, 7)}<rect x="11" y="1" width="6" height="5" rx="1" fill="currentColor" fill-opacity=".5" stroke="none"/>`),
  sub: G(`${BOX(1, 1, 9, 7)}<rect x="11" y="7" width="6" height="5" rx="1" fill="currentColor" fill-opacity=".5" stroke="none"/>`),
  subsup: G(`${BOX(0, 4.5, 7, 6)}<rect x="8" y="1" width="5" height="4" rx="1" fill="currentColor" fill-opacity=".5" stroke="none"/><rect x="8" y="8" width="5" height="4" rx="1" fill="currentColor" fill-opacity=".5" stroke="none"/>`),
  sum: G(`<path d="M14 2H4l5 4.5L4 11h10"/>`),
  int: G(`<path d="M11 1.5c-2 0-2.6 1.6-2.9 3.4l-1.4 6.4c-.3 1.6-1 2.2-2.2 2.2"/>`),
  lim: G(`<path d="M2 3v7"/><path d="M2 10h4"/><path d="M7 4v6"/><path d="M9 5v5"/><path d="M9 7.5c1.6-1.2 2.6-.4 2.6 1.5v2"/><path d="M13 10.5h4"/><path d="M15.5 9l1.5 1.5-1.5 1.5"/>`),
  paren: G(`<path d="M6 1C3.5 3 3.5 10 6 12"/><path d="M12 1c2.5 2 2.5 9 0 11"/>${BOX(7, 4, 4, 5, 0.7)}`),
  align: G(`<rect x="2" y="2" width="6" height="3" rx="1" fill="currentColor" fill-opacity=".8" stroke="none"/><path d="M10 3.5h2"/><rect x="2" y="8" width="6" height="3" rx="1" fill="currentColor" fill-opacity=".8" stroke="none"/><path d="M10 9.5h2"/><path d="M13.5 3.5h3M13.5 9.5h3"/>`),
  hole: G(`<rect x="2.5" y="2.5" width="13" height="8" rx="1.5" stroke-dasharray="2.4 2"/>`),
};

/** 键面 = 图形 + 名称（两行，压在小键位里） */
const face = (glyph: string, name: string) =>
  `<span style="display:flex;flex-direction:column;align-items:center;gap:1px;line-height:1">${glyph}` +
  `<span style="font-size:9px;font-family:inherit;white-space:nowrap;opacity:.86">${name}</span></span>`;

/**
 * 结构键：MathLive 自带键盘把分式/上下标塞在数字键的 shift 面（要按 Shift 才出），
 * 用户明确要求"单击就能插"。这里自定义一个「结构」页签，每个键单击直接插入结构，
 * 键位里的 #@ / #? 是 MathLive 自己的参数占位符，插进去就是一个待填的空格。
 * 键面同时给图形示意和中文名，不再是一排纯文字。
 */
const STRUCT_LAYOUT: VkLayout = {
  label: "结构",
  tooltip: "分式 / 根号 / 上下标 / 求和 / 对齐（单击直接插入）",
  rows: [
    [
      { label: face(GLYPH.frac, "分式"), latex: "\\frac{#@}{#?}", tooltip: "分式" },
      { label: face(GLYPH.sqrt, "根号"), latex: "\\sqrt{#@}", tooltip: "根号" },
      { label: face(GLYPH.rootn, "n次根"), latex: "\\sqrt[#?]{#@}", tooltip: "n 次根" },
      { label: face(GLYPH.sup, "上标"), latex: "#@^{#?}", tooltip: "上标" },
      { label: face(GLYPH.sub, "下标"), latex: "#@_{#?}", tooltip: "下标" },
      { label: face(GLYPH.subsup, "上下标"), latex: "#@_{#?}^{#?}", tooltip: "上下标" },
    ],
    [
      { label: face(GLYPH.sum, "求和"), latex: "\\sum_{#?}^{#?}{#@}", tooltip: "求和" },
      { label: face(GLYPH.int, "积分"), latex: "\\int_{#?}^{#?}{#@}", tooltip: "积分" },
      { label: face(GLYPH.lim, "极限"), latex: "\\lim_{#@ \\to #?}{#@}", tooltip: "极限" },
      { label: face(GLYPH.paren, "括号"), latex: "\\left(#@\\right)", tooltip: "括号" },
      { label: face(GLYPH.align, "对齐"), latex: "\\begin{aligned}#@ &= #?\\\\ #@ &= #?\\end{aligned}", tooltip: "多行对齐" },
      { label: face(GLYPH.hole, "占位"), latex: "\\placeholder{}", tooltip: "插入一个占位框" },
    ],
  ],
};

const MathField = forwardRef<MathFieldHandle, Props>(function MathField({ initialValue, onChange }, ref) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const mfRef = useRef<MathfieldElement | null>(null);
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const initialRef = useRef(initialValue);

  useImperativeHandle(ref, () => ({
    getValue: () => mfRef.current?.value ?? "",
    setValue: (latex: string) => { if (mfRef.current) mfRef.current.value = latex; },
    insert: (latex: string) => {
      const mf = mfRef.current;
      if (!mf) return;
      mf.executeCommand("insert", latex);
      mf.focus();
    },
    execCommand: (cmd: MathGridCommand) => {
      const mf = mfRef.current;
      if (!mf) return false;
      const before = mf.value;
      try {
        mf.executeCommand(cmd);
        mf.focus();
        return mf.value !== before;
      } catch {
        return false;
      }
    },
    focus: () => mfRef.current?.focus(),
    toggleVirtualKeyboard: () => {
      const w = window as unknown as { mathVirtualKeyboard?: { visible: boolean; show: () => void; hide: () => void } };
      const vkbd = w.mathVirtualKeyboard;
      if (!vkbd) return;
      if (vkbd.visible) vkbd.hide();
      else { mfRef.current?.focus(); vkbd.show(); }
    },
    hideVirtualKeyboard: () => {
      const w = window as unknown as { mathVirtualKeyboard?: { hide: () => void } };
      w.mathVirtualKeyboard?.hide();
    },
  }), []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // 字体目录：Tauri 打包后资源在应用根 mathlive-fonts/（viteStaticCopy 复制）
    MathfieldElement.fontsDirectory = "./mathlive-fonts";
    // R10：虚拟键盘是页面级单例，默认 z-index 低于公式弹窗遮罩(2000)，
    // 点键盘会穿透到遮罩导致弹窗关闭。把键盘层级提到遮罩之上。
    document.documentElement.style.setProperty("--keyboard-zindex", "3000");
    // R12：MathLive 内置键盘图标在 manual 策略下点击无效（会误导用户反复点它），
    // 统一改用弹窗顶部的"屏幕键盘"按钮控制；这里隐藏内置图标，避免干扰。
    const hideBuiltinKeyboardToggle = document.createElement("style");
    hideBuiltinKeyboardToggle.textContent =
      "math-field::part(virtual-keyboard-toggle){display:none!important}";
    document.head.appendChild(hideBuiltinKeyboardToggle);
    // 屏幕键盘第一页改成「结构」专页：分式/根号/上下标/求和/对齐/占位，单击即插，不用按 Shift。
    try {
      const vk = (window as unknown as { mathVirtualKeyboard?: VirtualKeyboardLike }).mathVirtualKeyboard;
      if (vk) vk.layouts = [STRUCT_LAYOUT, "numeric", "symbols", "alphabetic", "greek"];
    } catch { /* 旧版 MathLive 无 layouts 时忽略 */ }
    const mf = new MathfieldElement();
    mf.value = initialRef.current;
    mf.setAttribute("style", [
      "font-size: 20px",
      "min-height: 88px",
      "width: 100%",
      "padding: 12px 14px",
      "box-sizing: border-box",
      "border: 1px solid var(--n4)",
      "border-radius: 8px",
      "background: var(--n9)",
      "color: var(--n7)",
      "--caret-color: var(--accent)",
      "--selection-background-color: color-mix(in srgb, var(--accent) 24%, transparent)",
      "--contains-highlight-background-color: color-mix(in srgb, var(--warn) 20%, transparent)",
      // 占位符默认 40% 透明、很难看见（用户反馈"点了分式像没反应"）；
      // 提到不透明 + 深灰，\placeholder{} 直接显示成醒目的方块。
      "--placeholder-color: var(--n8)",
      "--placeholder-opacity: 1",
      // R9/R12：显式放开鼠标事件，保证单击定位光标 / 拖拽选区可用。
      // WebView2 下 touch-action:auto 会让浏览器把手势识别优先于 MathLive 的
      // 指针定位，改成 manipulation 保留点击、禁掉双击缩放干扰。
      "pointer-events: auto",
      "touch-action: manipulation",
    ].join(";"));
    // R12：去掉 MathLive 未识别的 virtual-keyboard-mode 属性；
    // policy 设为 auto，让点击公式时 MathLive 自己接管焦点与光标定位。
    mf.setAttribute("math-virtual-keyboard-policy", "auto");
    mf.setAttribute("smart-fence", "true");
    mf.setAttribute("smart-superscript", "true");
    mf.setAttribute("fraction-nesting", "accumulative");
    mf.setAttribute("menu-items", "");
    const onInput = () => changeRef.current(mf.value);
    mf.addEventListener("input", onInput);
    host.appendChild(mf);
    mfRef.current = mf;
    // 让 WebView2 的原生触摸键盘可被 MathLive 虚拟键盘接管
    try {
      const w = window as unknown as { mathVirtualKeyboard?: { show: () => void; hide: () => void } };
      void w.mathVirtualKeyboard;
    } catch { /* 无虚拟键盘 API 时忽略 */ }
    // R13：WebView2(Edg/158) 下 MathLive 自带的 pointerdown 光标定位失效——
    // 事件已到达 math-field，但 selection 不随点击移动（受控 Chromium 正常）。
    // 用 MathLive 公开的 getOffsetFromPoint(clientX, clientY) 自己接管定位：
    // 坐标→offset 正常，mf.position=offset 也能移动光标。延后一拍执行，
    // 覆盖 MathLive 内部可能写入的旧位置，同时保留拖拽选区。
    let dragStartOffset: number | null = null;
    const offsetAt = (x: number, y: number) => {
      const offset = mf.getOffsetFromPoint(x, y);
      return offset >= 0 ? offset : null;
    };
    const onPointerDown = (e: PointerEvent) => {
      mf.focus();
      const x = e.clientX, y = e.clientY, shift = e.shiftKey;
      // 延后到 MathLive 内部 pointerdown 处理之后再定位，确保覆盖其默认行为。
      window.setTimeout(() => {
        const offset = offsetAt(x, y);
        if (offset === null) return;
        if (shift && dragStartOffset !== null) {
          mf.selection = {
            ranges: [[Math.min(dragStartOffset, offset), Math.max(dragStartOffset, offset)]],
            direction: "backward",
          };
        } else {
          mf.position = offset;
          dragStartOffset = offset;
        }
      }, 0);
    };
    const onPointerMove = (e: PointerEvent) => {
      // 按住左键拖拽 = 连续选区（起点在 pointerdown 时锁定，不被覆盖）
      if (e.buttons !== 1 || dragStartOffset === null) return;
      const x = e.clientX, y = e.clientY;
      window.setTimeout(() => {
        const offset = offsetAt(x, y);
        if (offset === null || dragStartOffset === null) return;
        mf.selection = {
          ranges: [[Math.min(dragStartOffset, offset), Math.max(dragStartOffset, offset)]],
          direction: offset < dragStartOffset ? "backward" : "forward",
        };
      }, 0);
    };
    const onPointerUp = () => { dragStartOffset = null; };
    mf.addEventListener("pointerdown", onPointerDown);
    mf.addEventListener("pointermove", onPointerMove);
    mf.addEventListener("pointerup", onPointerUp);
    return () => {
      mf.removeEventListener("input", onInput);
      mf.removeEventListener("pointerdown", onPointerDown);
      mf.removeEventListener("pointermove", onPointerMove);
      mf.removeEventListener("pointerup", onPointerUp);
      // 弹窗关闭时收起虚拟键盘，避免键盘残留盖住其他界面
      try {
        const w = window as unknown as { mathVirtualKeyboard?: { hide: () => void } };
        w.mathVirtualKeyboard?.hide();
      } catch { /* ignore */ }
      hideBuiltinKeyboardToggle.remove();
      mf.remove();
      mfRef.current = null;
    };
  }, []);

  return <div ref={hostRef} />;
});

export default MathField;
