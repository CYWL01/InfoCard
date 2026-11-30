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

export interface MathFieldHandle {
  /** 当前 LaTeX 源码 */
  getValue: () => string;
  /** 设置 LaTeX 源码（编辑已有公式时回填） */
  setValue: (latex: string) => void;
  /** 在光标处插入模板 LaTeX */
  insert: (latex: string) => void;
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
    const mf = new MathfieldElement();
    mf.value = initialRef.current;
    mf.setAttribute("style", [
      "font-size: 20px",
      "min-height: 88px",
      "width: 100%",
      "padding: 12px 14px",
      "box-sizing: border-box",
      "border: 1px solid #94a3b8",
      "border-radius: 8px",
      "background: #fff",
      "color: #0f172a",
      "--caret-color: #0969da",
      "--selection-background-color: #d0e4ff",
      "--contains-highlight-background-color: #fff3cd",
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
