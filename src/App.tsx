import { useEffect, useRef, Suspense, lazy, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import ClipboardPage from "./pages/clipboard/ClipboardPage";
import InfoCardPage from "./pages/infocard/InfoCardPage";
import { PageErrorBoundary } from "./components/PageErrorBoundary";
import { useThemeStore } from "./store/theme";
import { useSurfaceStore } from "./store/surface";
import { useEditorPrefsStore } from "./store/editorPrefs";
import { applyBackgroundVars, useBackgroundStore, type BgSettings } from "./store/background";
import { useWindowState } from "./store/window";
import { useClipboardStore } from "./store/clipboard";
import { api } from "./lib/api";
import {
  type SizeState,
  type WinSize,
  explicitSizeFromSettings,
  DEFAULT_SIZE,
  clearAllTunedSizes,
  markProgrammaticSize,
  isProgrammaticSizeActive,
  saveCurrentState,
  sizeToPatch,
  validateSize,
} from "./lib/window-size-config";
import { getCurrentWindow } from "@tauri-apps/api/window";

// 截图覆盖窗（仅独立窗口使用，懒加载）
const ShotPage = lazy(() => import("./pages/shot/ShotPage"));
import ToastWindow from "./pages/ToastWindow";
// 独立条目编辑器窗（懒加载；图片双击直接贴图，无预览窗）
const EntryEditorPage = lazy(() => import("./pages/editor/EntryEditorPage"));
// 独立设置窗口（懒加载，仅 settings 窗使用）
const SettingsPage = lazy(() => import("./pages/settings/SettingsPage"));
// 资料夹「新建」独立窗口（懒加载，仅 stash-new 窗使用）
const StashComposerPage = lazy(() => import("./pages/stash/StashComposerPage"));
// 贴图浮窗（label = pin-<n>，每个贴图一个独立透明窗口）
import PinPage from "./pages/pin/PinPage";
import NotePinPage from "./pages/pin/NotePinPage";
// 公式屏幕键盘：独立窗口（label = math-keyboard），可拖可跨屏
const MathKeyboardPage = lazy(() => import("./pages/mathkbd/MathKeyboardPage"));
// 贴图右键菜单：独立置顶透明窗，永远盖在贴图之上
import PinMenuPage from "./pages/pin/PinMenuPage";
// OCR 结果已并入统一编辑器窗口（entry-editor），由 EntryEditorPage 按来源切换标题与按钮。

/**
 * 审计 E11：首屏兜底。
 * 窗口以 visible:false 创建，若 JS 在 8s 内仍未挂载（打包资源损坏/启动异常），
 * 页面会永久空白。这里在模块加载时挂一个看门狗：超时且 #root 仍为空时渲染
 * 可直接重试的静态兜底页（构建后的 CSS 独立加载，因此即使 App 渲染失败也有样式）。
 */
const BOOT_TIMEOUT_MS = 8000;
const bootWatchdog: number | undefined = (() => {
  try {
    return window.setTimeout(() => {
      const root = document.getElementById("root");
      if (!root || root.childElementCount > 0) return;
      const box = document.createElement("div");
      box.className = "boot-fallback";
      box.setAttribute("role", "alert");
      const title = document.createElement("div");
      title.className = "boot-fallback-title";
      title.textContent = "InfoCard";
      const sub = document.createElement("div");
      sub.className = "boot-fallback-sub";
      sub.textContent = "启动超时，请重试 / Startup timed out. Please retry.";
      const btn = document.createElement("button");
      btn.className = "btn btn-secondary boot-fallback-btn";
      btn.textContent = "重新加载 / Reload";
      btn.addEventListener("click", () => window.location.reload());
      box.append(title, sub, btn);
      root.append(box);
      void import("./lib/api")
        .then(({ api }) => api.logLine("[boot] 8s 内未挂载，已显示兜底页"))
        .catch(() => {});
    }, BOOT_TIMEOUT_MS);
  } catch {
    return undefined;
  }
})();

const LEGACY_GLASS_VARS = [
  "--glass-content", "--settings-glass-bg", "--glass-content-blur",
  "--glass", "--glass-blur", "--glass-veil",
  "--ds-fill-content", "--ds-fill-nav", "--ds-fill-control", "--ds-fill-transient",
  "--ds-blur-content", "--ds-blur-nav", "--ds-blur-control", "--ds-blur-transient",
  "--ds-veil-alpha",
];

/** Remove legacy inline glass variables so they cannot override the solid palette. */
function clearLegacyGlassVars() {
  const root = document.documentElement;
  for (const key of LEGACY_GLASS_VARS) root.style.removeProperty(key);
}

/** 主窗当前所处的尺寸状态（页面 + 信息卡片布局）。 */
function sizeStateOf(page: string, layout: string): SizeState {
  if (page !== "infocard") return "clipboard";
  return layout === "wide" ? "infocard_wide" : "infocard_narrow";
}

/** 程序主动设置主窗尺寸：先打保护标记，主窗的 resize 监听不会把这次变动记成“用户手动调整”。 */
function applyMainSize(state: SizeState, w: number, h: number): Promise<void> {
  markProgrammaticSize();
  if (state === "clipboard") return api.setMainSize(w, h);
  if (state === "infocard_wide") return api.setWide(w, h);
  return api.setNarrow(w, h);
}

export default function App() {
  const theme = useThemeStore((s) => s.theme);
  const logoColor = useThemeStore((s) => s.logoColor);
  const surface = useSurfaceStore((s) => s.surface);
  const showLineNumbers = useEditorPrefsStore((s) => s.showLineNumbers);
  const bg = useBackgroundStore();
  const page = useWindowState((s) => s.page);
  const setPage = useWindowState((s) => s.setPage);
  const infoLayout = useWindowState((s) => s.infoLayout);
  const windowLabel = useMemo(() => {
    try {
      return getCurrentWindow().label;
    } catch {
      return "main";
    }
  }, []);
  const isShot = windowLabel === "shot";
  const isSettings = windowLabel === "settings";
  const isOcr = false; // OCR 结果已并入统一编辑器窗口，无独立 ocr 窗口
  const isToast = windowLabel === "toast";
  const isEditor = windowLabel === "entry-editor";
  const isStashNew = windowLabel === "stash-new";
  /** 独立置顶的贴图右键菜单窗（不能落进 isPin，否则会被当作贴图管理） */
  const isPinMenu = windowLabel === "pin-menu";
  /** 静态贴图窗口 pin（首个贴图复用）+ 运行时多实例 pin-<n> */
  const isPin = !isPinMenu && (windowLabel === "pin" || windowLabel.startsWith("pin-"));
  /** 文字贴图（无窗口迷你编辑器）：pin-note-<n> */
  const isPinNote = windowLabel.startsWith("pin-note-");
  /** 公式屏幕键盘独立窗：只渲染键盘，不参与主窗任何逻辑 */
  const isMathKeyboard = windowLabel === "math-keyboard";
  const isMainWindow = !isShot && !isSettings && !isOcr && !isToast && !isPin && !isPinMenu && !isEditor && !isStashNew && !isMathKeyboard;

  // 层级规则：点哪个窗口，哪个窗口就到最上（不再由主窗常驻置顶决定）
  useEffect(() => {
    if (isToast || isPin || isShot) return; // 浮层窗口不参与
    const raise = () => {
      try {
        void getCurrentWindow().setFocus();
      } catch {
        /* ignore */
      }
    };
    window.addEventListener("pointerdown", raise, true);
    return () => window.removeEventListener("pointerdown", raise, true);
  }, [isToast, isPin, isShot, isSettings]);
  const mainVisibleReported = useRef(false);
  const pageRef = useRef(page);
  pageRef.current = page;
  // V4：把 main 当前所处 state 写到 localStorage，供设置窗口判断"保存后是否立即生效"
  useEffect(() => {
    if (!isMainWindow) return;
    const state: SizeState = page === "clipboard" ? "clipboard" : infoLayout === "wide" ? "infocard_wide" : "infocard_narrow";
    saveCurrentState(state);
  }, [page, infoLayout, isMainWindow]);
  // 页面切换/启动恢复尺寸期间忽略原生 Resize，避免初始 400×660 覆盖已保存尺寸。
  const sizeReadyRef = useRef(false);

  // 审计 E11：一旦 App 挂载成功就取消首屏看门狗
  useEffect(() => {
    if (bootWatchdog !== undefined) window.clearTimeout(bootWatchdog);
  }, []);

  // 唯一主题入口：html[data-theme]（明亮奶白 / 暗色暖暗）
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    // Logo 方块底色：brand（固定品牌暖色）/ accent（跟随主题色）/ dark（中性深色）
    document.documentElement.setAttribute("data-logo", logoColor);
    // 界面材质：实色皮肤只作用于常规窗；shot / pin / toast 必须透明看到底图，强制 glass。
    const isTransparentWindow = isToast || isShot || isPin || isPinMenu;
    document.documentElement.setAttribute("data-surface", isTransparentWindow ? "glass" : surface);
    // 编辑器行号开关：默认开，关时在 editor-readability.css 隐藏块行号
    document.documentElement.setAttribute("data-show-line-numbers", showLineNumbers ? "true" : "false");
    // 按窗口作用域写入 data-window：ocr 落入 main，按常规窗铺背景图。
    const windowKind = isToast
      ? "toast"
      : isShot
        ? "shot"
        : isPinMenu
          ? "pin"
          : isPin
            ? "pin"
            : isSettings || isStashNew
              ? "settings"
              : "main";
    document.documentElement.setAttribute("data-window", windowKind);
  }, [theme, logoColor, surface, showLineNumbers, isToast, isShot, isPin, isPinMenu, isSettings]);

  // 壁纸文件丢失自愈：图片壁纸被外部删掉（资源管理器里删、图库清空）时，
  // 回落到纯色底，避免留下一片空白 + 失效路径。
  useEffect(() => {
    if (bg.kind !== "image" || !bg.imagePath) return;
    let alive = true;
    const check = () => {
      void api
        .listBackgrounds()
        .then((list) => {
          if (!alive) return;
          const path = useBackgroundStore.getState().imagePath;
          if (!path) return;
          const exists = list.items.some((x) => x.path === path);
          if (exists) return;
          useBackgroundStore.getState().patch({
            kind: "plain",
            imagePath: null,
            accentManual: false,
          });
        })
        .catch(() => {});
    };
    check();
    window.addEventListener("focus", check);
    return () => {
      alive = false;
      window.removeEventListener("focus", check);
    };
  }, [bg.kind, bg.imagePath]);

  // 清理历史版本可能残留的内联玻璃变量，避免覆盖实色配方。
  useEffect(() => {
    clearLegacyGlassVars();
  }, []);

  // 背景（用户导入图片 / 纯色）：写入 --bg-image / --bg-blur / --bg-scrim
  useEffect(() => {
    applyBackgroundVars(theme, bg);
  }, [theme, bg.kind, bg.imagePath, bg.blur, bg.scrim, bg.version]);


  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === "ic_surface_mode") useSurfaceStore.getState().hydrate();
      if (e.key === "ic_show_line_numbers" || e.key === "ic_math_image_fallback") useEditorPrefsStore.getState().hydrate();
      if (e.key === "ic_bg_settings_v2") bg.hydrate();
    };
    // WebView2 里 storage 事件不保证跨窗口送达：窗口重新聚焦时再兜底读一次
    const onFocus = () => {
      useSurfaceStore.getState().hydrate();
      useEditorPrefsStore.getState().hydrate();
      bg.hydrate();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", onFocus);
    };
  }, [bg.hydrate]);

  // 背景图导入/移除由后端广播：WebView2 的 storage 事件不保证跨窗送达。
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen<Partial<BgSettings>>("bg-changed", (e) => {
      bg.applyRemote(e.payload);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [bg.applyRemote]);

  // 启动时同步运行中的窗口/托盘图标（图标固定为新版标记，不随主题变化）
  useEffect(() => {
    if (!isMainWindow) return;
    // 启动早期 IPC 可能还没就绪：失败时最多重试 3 次
    let cancelled = false;
    let attempt = 0;
    const run = () => {
      if (cancelled) return;
      attempt += 1;
      void api.setAppIcon().catch(() => {
        if (!cancelled && attempt < 3) window.setTimeout(run, 1200);
      });
    };
    const timer = window.setTimeout(run, 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isMainWindow]);

  // 跨窗口同步（主窗/设置窗各自是独立 webview，共享 localStorage）：
  // storage 事件即时同步，窗口重新聚焦时再从 localStorage 兜底读一次。
  useEffect(() => {
    const syncTheme = (raw: string | null) => {
      if (raw !== "light" && raw !== "dark") return;
      const store = useThemeStore.getState();
      if (store.theme !== raw) store.setTheme(raw);
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === "ic_theme") syncTheme(e.newValue);
    };
    const onFocus = () => {
      try {
        syncTheme(localStorage.getItem("ic_theme"));
      } catch {
        /* ignore */
      }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", onFocus);
    onFocus();
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // Win+W 唤起：后端只负责显示窗口并广播 stash-open，
  // 这里统一切到剪贴板页 + 资料夹源，避免停在信息卡片页时只弹窗不切源。
  useEffect(() => {
    if (!isMainWindow) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen("stash-open", () => {
      useWindowState.getState().setPage("clipboard");
      useClipboardStore.getState().switchSource("stash");
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [isMainWindow]);

  // Win+V 唤起：语义固定为「剪切板」。后端只负责显示窗口 + 广播 clip-open，
  // 这里统一切回剪贴板页与剪切板源（清筛选/搜索词），并通知列表滚回顶部。
  useEffect(() => {
    if (!isMainWindow) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen("clip-open", () => {
      useWindowState.getState().setPage("clipboard");
      useClipboardStore.getState().switchSource("clip");
      window.dispatchEvent(new Event("ic-clip-reset-scroll"));
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [isMainWindow]);

  // 信息卡片热键：Alt+W 进窄列、Alt+E 进宽版。后端只显示窗口 + 广播 card-open(布局)，
  // 这里先定布局再切页，尺寸效果按 infoLayout 恢复对应宽度。
  useEffect(() => {
    if (!isMainWindow) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen<string>("card-open", (e) => {
      const layout = e.payload === "wide" ? "wide" : "narrow";
      useWindowState.getState().setInfoLayout(layout);
      useWindowState.getState().setPage("infocard");
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [isMainWindow]);

  // 失焦自动隐藏（主窗级，对剪贴板 / 资料夹 / 卡片所有页面统一生效）。
  // 规则：只有点到主窗外部（窗口 blur）才收起；窗内切换页面是同一窗口内导航，
  // 不触发 blur，因此不会误藏。原先该逻辑只绑在剪贴板页，切到资料夹/卡片页即失效。
  useEffect(() => {
    if (!isMainWindow) return;
    let blurTimer: ReturnType<typeof setTimeout> | null = null;
    let lastMouseDown = 0;
    const onPointerDown = () => {
      lastMouseDown = Date.now();
    };
    const hideSoon = (delay: number) => {
      if (blurTimer) clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        // 后端 hide_main_window 已统一处理置顶/豁免判断，这里不再重复查 isAlwaysOnTop
        void api.hideWindow();
      }, delay);
    };
    const onBlur = () => {
      if (!useClipboardStore.getState().settings.autohide) return;
      // 刚在窗内点击的 300ms 内不收起，避免把窗内交互误判成失焦；
      // 但不能直接丢弃这次失焦——等到保护窗结束再补一次收起，避免漏藏。
      const since = Date.now() - lastMouseDown;
      if (since < 300) {
        hideSoon(300 - since + 30);
        return;
      }
      hideSoon(60);
    };
    const onFocus = () => {
      if (blurTimer) {
        clearTimeout(blurTimer);
        blurTimer = null;
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      if (blurTimer) clearTimeout(blurTimer);
    };
  }, [isMainWindow]);

  useEffect(() => {
    document.documentElement.lang = "zh-CN";
  }, []);

  useEffect(() => {
    void api.logLine(`App mounted label=${windowLabel}`);
  }, [windowLabel]);

  // 一次性注入各类型测试历史（供双击编辑/预览验收）。仅 dev 构建执行：
  // release 不带示例数据，是否注入由后端 kv 判定，localStorage 完全不参与。
  useEffect(() => {
    if (!import.meta.env.DEV || !isMainWindow) return;
    // v3：本轮验收前自动清空历史并重写测试数据（含小图/大图贴图样例）。
    const SEED_KEY = "ic_test_seeded_v4";
    if (localStorage.getItem(SEED_KEY) === "1") return;
    let cancelled = false;
    let attempt = 0;
    const run = () => {
      if (cancelled) return;
      attempt += 1;
      void api.seedTestEntries().then(
        () => {
          localStorage.setItem(SEED_KEY, "1");
        },
        () => {
          if (!cancelled && attempt < 4) window.setTimeout(run, 1000);
        },
      );
    };
    const timer = window.setTimeout(run, 1200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isMainWindow]);

  // 首屏可见性守卫：DOM 已挂载但整页不可见（透明度/尺寸异常）时强制显示。
  // 背景：WebView2 以 visible:false 创建时可能把首帧锁在 opacity:0，
  // show() 后不再重新合成，表现为「一片空白只剩底色」。
  useEffect(() => {
    let cancelled = false;
    const pageRoot = (): HTMLElement | null => {
      const root = document.getElementById("root");
      const direct = (root?.firstElementChild as HTMLElement | null) ?? null;
      if (direct && direct.classList.contains("app-shell")) {
        return (direct.firstElementChild as HTMLElement | null) ?? direct;
      }
      return direct;
    };
    const ensureVisible = () => {
      if (cancelled) return;
      const page = pageRoot();
      if (!page) return;
      const cs = getComputedStyle(page);
      const rect = page.getBoundingClientRect();
      const broken =
        parseFloat(cs.opacity) < 0.99 ||
        cs.visibility === "hidden" ||
        cs.display === "none" ||
        rect.width < 10 ||
        rect.height < 10;
      if (broken) {
        page.style.animation = "none";
        page.style.opacity = "1";
        page.style.visibility = "visible";
        page.style.filter = "none";
        if (page.style.display === "none") page.style.display = "";
        document.querySelectorAll<HTMLElement>(".page-enter").forEach((el) => {
          el.style.animation = "none";
          el.style.opacity = "1";
          el.style.filter = "none";
        });
        void api.logLine(
          `[guard] 页面不可见，已强制显示 label=${windowLabel} opacity=${cs.opacity} w=${Math.round(rect.width)} h=${Math.round(rect.height)}`,
        );
      }
      // 正常可见：用静默命令通知后端，替代已删除的 `App visible` 日志（避免自愈误重载）
      if (!mainVisibleReported.current && windowLabel === "main") {
        mainVisibleReported.current = true;
        void invoke("mark_main_visible").catch(() => {});
      }
    };
    const raf = requestAnimationFrame(() => requestAnimationFrame(ensureVisible));
    const timer = window.setTimeout(ensureVisible, 400);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [windowLabel]);

  // 禁用默认右键菜单
  useEffect(() => {
    const handler = (e: MouseEvent) => e.preventDefault();
    window.addEventListener("contextmenu", handler);
    return () => window.removeEventListener("contextmenu", handler);
  }, []);

  // 每个页面记住用户调整后的物理尺寸；没有记录时才用默认窄版。
  // 信息卡片是例外：严格"默认窄"——每次切入都重置窄列，不恢复上次手动切到的宽版。
  // 尺寸唯一权威来源 = settings.json 三态字段（缺省用默认值）；localStorage 旧“拖拽微调”不再参与。
  // 启动/切页只应用配置值，并先打程序改尺寸保护标记。
  useEffect(() => {
    if (!isMainWindow) return;
    sizeReadyRef.current = false;
    const apply = async () => {
      let cfg: import("./types").Settings | null = null;
      try {
        cfg = await api.getSettings();
      } catch {
        /* 设置读取失败时退回默认 */
      }
      const state = sizeStateOf(page, useWindowState.getState().infoLayout);
      const size: WinSize = explicitSizeFromSettings(cfg, state) ?? DEFAULT_SIZE[state];
      await applyMainSize(state, size.w, size.h);
    };
    void apply();
    const timer = window.setTimeout(() => {
      sizeReadyRef.current = true;
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [page, isMainWindow]);

  // 启动清扫：旧版存在 localStorage 的尺寸记忆（曾压过 settings.json）一次性删除，
  // 避免升级/重装后旧值再被读出来。
  useEffect(() => {
    if (!isMainWindow) return;
    clearAllTunedSizes();
  }, [isMainWindow]);

  // 设置窗“保存 / 恢复默认 / 清空”后经后端事件通知主窗：当前正处于该状态才立即应用。
  useEffect(() => {
    if (!isMainWindow) return;
    let un: (() => void) | undefined;
    let disposed = false;
    void listen<{ state: SizeState; w: number; h: number }>("wm-apply-size", (e) => {
      const cur = sizeStateOf(pageRef.current, useWindowState.getState().infoLayout);
      if (cur !== e.payload.state) return;
      void applyMainSize(cur, e.payload.w, e.payload.h);
    }).then((fn) => {
      if (disposed) fn();
      else un = fn;
    });
    return () => {
      disposed = true;
      un?.();
    };
  }, [isMainWindow]);

  // 原生 resize：只有“用户手动拖边框”才记账。
  // - 程序改尺寸保护窗口内到达的 resize 一律忽略，并撤销挂起的写回（防旧防抖在恢复默认之后覆盖）；
  // - 窗口隐藏期间的 resize 忽略；
  // - 手动调整：防抖写 settings.json + 实时广播设置窗；不写 localStorage。
  useEffect(() => {
    if (!isMainWindow) return;
    let un: (() => void) | undefined;
    let emitTimer: number | undefined;
    let saveTimer: number | undefined;
    void getCurrentWindow()
      .onResized(({ payload }) => {
        if (!sizeReadyRef.current) return;
        const w = payload.width / (window.devicePixelRatio || 1);
        const h = payload.height / (window.devicePixelRatio || 1);
        const size = validateSize(w, h);
        if (!size) return;
        if (isProgrammaticSizeActive()) {
          window.clearTimeout(emitTimer);
          window.clearTimeout(saveTimer);
          return;
        }
        if (document.visibilityState === "hidden") return;
        const state = sizeStateOf(pageRef.current, useWindowState.getState().infoLayout);
        // 实时广播给设置窗（短节流）
        window.clearTimeout(emitTimer);
        emitTimer = window.setTimeout(() => {
          void api.reportWinSize(state, size.w, size.h).catch(() => {});
        }, 60);
        // 拖动即视为已保存：短节流后写回配置，设置页数字 = 当前实际尺寸
        window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(() => {
          void api
            .setSettings(sizeToPatch(state, size) as Parameters<typeof api.setSettings>[0])
            .catch(() => {});
        }, 300);
      })
      .then((f) => (un = f));
    return () => {
      window.clearTimeout(emitTimer);
      window.clearTimeout(saveTimer);
      un?.();
    };
  }, [isMainWindow]);

  if (isToast) {
    return <ToastWindow />;
  }

  if (isPinMenu) {
    return (
      <PageErrorBoundary label="pin-menu">
        <PinMenuPage />
      </PageErrorBoundary>
    );
  }

  if (isPin && isPinNote) {
    return (
      <PageErrorBoundary label="pin">
        <NotePinPage />
      </PageErrorBoundary>
    );
  }

  if (isPin) {
    return (
      <PageErrorBoundary label="pin">
        <PinPage />
      </PageErrorBoundary>
    );
  }

  if (isShot) {
    return (
      <PageErrorBoundary label="shot">
        <Suspense fallback={null}>
          <ShotPage />
        </Suspense>
      </PageErrorBoundary>
    );
  }

  if (isSettings) {
    return (
      <PageErrorBoundary label="settings">
        <Suspense fallback={<div className="loading-wrap"><span className="spinner" /></div>}>
          <SettingsPage />
        </Suspense>
      </PageErrorBoundary>
    );
  }

  if (isStashNew) {
    return (
      <PageErrorBoundary label="stash-new">
        <Suspense fallback={null}>
          <StashComposerPage />
        </Suspense>
      </PageErrorBoundary>
    );
  }

  if (isMathKeyboard) {
    return (
      <PageErrorBoundary label="math-keyboard">
        <Suspense fallback={null}>
          <MathKeyboardPage />
        </Suspense>
      </PageErrorBoundary>
    );
  }

  if (isEditor) {
    return (
      <PageErrorBoundary label="entry-editor">
        <Suspense fallback={null}>
          <EntryEditorPage />
        </Suspense>
      </PageErrorBoundary>
    );
  }

  return (
    <div className="app-shell">
      {/* 审计 E8：页面级错误边界，单页渲染异常不整窗白屏；切换页面时 key 变化自动重置 */}
      {page === "clipboard" ? (
        <PageErrorBoundary key="clipboard" label="clipboard">
          <ClipboardPage
            onCards={() => {
              // 从剪贴板进入信息卡片：沿用约定，默认窄列
              useWindowState.getState().setInfoLayout("narrow");
              setPage("infocard");
            }}
          />
        </PageErrorBoundary>
      ) : (
        <PageErrorBoundary key="infocard" label="infocard">
          <InfoCardPage onBack={() => setPage("clipboard")} />
        </PageErrorBoundary>
      )}
    </div>
  );
}

