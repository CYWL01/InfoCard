import type { Settings } from "../types";

/** 窗口尺寸的三种状态：同一 main 窗口在剪贴板 / 信息卡片窄列 / 信息卡片宽版下的尺寸 */
export type SizeState = "clipboard" | "infocard_narrow" | "infocard_wide";

export interface WinSize {
  w: number;
  h: number;
}

/** 各状态写死默认值（与 api.setNarrow / setWide 默认一致） */
export const DEFAULT_SIZE: Record<SizeState, WinSize> = {
  clipboard: { w: 431, h: 808 },
  infocard_narrow: { w: 431, h: 808 },
  infocard_wide: { w: 1180, h: 808 },
};

export const ALL_SIZE_STATES: SizeState[] = ["clipboard", "infocard_narrow", "infocard_wide"];

export const SIZE_STATE_LABEL: Record<SizeState, string> = {
  clipboard: "剪贴板 / 资料夹",
  infocard_narrow: "信息卡片 · 窄列",
  infocard_wide: "信息卡片 · 宽版",
};

/** 合法范围（与后端 set_settings 校验一致） */
export const W_MIN = 320;
export const W_MAX = 3840;
export const H_MIN = 400;
export const H_MAX = 2160;

/** 六字段在 Settings 上的键名 */
const FIELD: Record<SizeState, { w: keyof Settings; h: keyof Settings }> = {
  clipboard: { w: "clipboard_w", h: "clipboard_h" },
  infocard_narrow: { w: "infocard_narrow_w", h: "infocard_narrow_h" },
  infocard_wide: { w: "infocard_wide_w", h: "infocard_wide_h" },
};

/** localStorage 键（拖拽微调，按 state 细分，兼容旧 clipboard 键） */
export const LS_KEY: Record<SizeState, string> = {
  clipboard: "ic_win_size_clipboard",
  infocard_narrow: "ic_win_size_infocard_narrow",
  infocard_wide: "ic_win_size_infocard_wide",
};
/** 旧版信息卡片键（不区分布局，仅用于一次性读取迁移） */
export const LS_KEY_LEGACY_INFOCARD = "ic_win_size_infocard";
/** main 窗口当前所处 state（跨窗口共享：main 写、设置页读，判断保存后是否立即生效） */
export const LS_CURRENT_STATE = "ic_current_size_state";

export function saveCurrentState(state: SizeState) {
  try {
    localStorage.setItem(LS_CURRENT_STATE, state);
  } catch {
    /* ignore */
  }
}

export function loadCurrentState(): SizeState | null {
  try {
    const v = localStorage.getItem(LS_CURRENT_STATE);
    return v === "clipboard" || v === "infocard_narrow" || v === "infocard_wide" ? v : null;
  } catch {
    return null;
  }
}

/** 校验一组尺寸，合法返回规整后的整数，否则 null */
export function validateSize(w: unknown, h: unknown): WinSize | null {
  if (typeof w !== "number" || typeof h !== "number") return null;
  if (!Number.isFinite(w) || !Number.isFinite(h)) return null;
  const wi = Math.round(w);
  const hi = Math.round(h);
  if (wi < W_MIN || wi > W_MAX || hi < H_MIN || hi > H_MAX) return null;
  return { w: wi, h: hi };
}

/** 从显式配置（Settings 六字段）读取某状态尺寸；字段不全或非法返回 null */
export function explicitSizeFromSettings(s: Partial<Settings> | null | undefined, state: SizeState): WinSize | null {
  if (!s) return null;
  const f = FIELD[state];
  const w = s[f.w];
  const h = s[f.h];
  if (typeof w !== "number" || typeof h !== "number") return null;
  return validateSize(w, h);
}

/** 取某状态当前有效尺寸：显式配置优先，其次默认值 */
export function effectiveSize(s: Partial<Settings> | null | undefined, state: SizeState): WinSize {
  return explicitSizeFromSettings(s, state) ?? DEFAULT_SIZE[state];
}

/** 读取 localStorage 拖拽微调尺寸（按 state 细分） */
export function loadTunedSize(state: SizeState): WinSize | null {
  try {
    const raw = localStorage.getItem(LS_KEY[state]);
    if (!raw) return null;
    const v = JSON.parse(raw) as { w?: number; h?: number };
    return validateSize(v?.w, v?.h);
  } catch {
    return null;
  }
}

/** 写入 localStorage 拖拽微调尺寸 */
export function saveTunedSize(state: SizeState, w: number, h: number) {
  const size = validateSize(w, h);
  if (!size) return;
  try {
    localStorage.setItem(LS_KEY[state], JSON.stringify(size));
  } catch {
    /* ignore */
  }
}

/** 清掉某状态的拖拽记忆（在设置页保存预设 / 恢复默认时用，让明确动作压过旧拖动） */
export function clearTunedSize(state: SizeState) {
  try {
    localStorage.removeItem(LS_KEY[state]);
  } catch {
    /* ignore */
  }
}

/** 把旧 localStorage 的 clipboar/infocard 键迁移到细分键（一次性，返回是否有迁移） */
export function migrateLegacyLocalStorage(): boolean {
  let migrated = false;
  try {
    // 旧剪贴板键名与现 clipboard 细分键相同，无需迁移。
    // 旧 infocard 键 → infocard_narrow（信息卡片旧行为即窄列）。
    const legacy = localStorage.getItem(LS_KEY_LEGACY_INFOCARD);
    if (legacy && !localStorage.getItem(LS_KEY.infocard_narrow)) {
      const v = JSON.parse(legacy) as { w?: number; h?: number };
      const size = validateSize(v?.w, v?.h);
      if (size) {
        localStorage.setItem(LS_KEY.infocard_narrow, JSON.stringify(size));
        migrated = true;
      }
    }
  } catch {
    /* ignore */
  }
  return migrated;
}

/** 程序自己改窗口尺寸时的保护标记（跨窗口共享：设置窗/主窗写，主窗 resize 监听读）。
 *  在保护窗口内到达的 resize 事件一律视为程序触发，不记为“用户手动调整”。 */
export const LS_PROGRAM_GUARD = "ic_size_program_guard";

/** 标记接下来的 resize 是程序触发的（调用 setMainSize / setNarrow / setWide 前先调用） */
export function markProgrammaticSize(ms = 800) {
  try {
    localStorage.setItem(LS_PROGRAM_GUARD, String(Date.now() + ms));
  } catch {
    /* ignore */
  }
}

/** 当前是否处于程序改尺寸保护窗口内 */
export function isProgrammaticSizeActive(): boolean {
  try {
    const raw = localStorage.getItem(LS_PROGRAM_GUARD);
    if (!raw) return false;
    const until = Number(raw);
    if (!Number.isFinite(until) || Date.now() > until) {
      localStorage.removeItem(LS_PROGRAM_GUARD);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 清掉所有历史遗留的 localStorage 尺寸记忆（旧版把“拖拽微调”存在这里，且优先级高于设置）。
 *  尺寸唯一权威来源改为 settings.json 后，启动时统一清扫，防止旧值在升级/重装后被重新读出来。 */
export function clearAllTunedSizes() {
  const keys = [
    ...ALL_SIZE_STATES.map((s) => LS_KEY[s]),
    LS_KEY_LEGACY_INFOCARD,
    "ic_win_size_infocard_wide",
    "ic_win_size_stash",
  ];
  for (const k of keys) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* ignore */
    }
  }
}

/** 把某状态的显式配置写进 patch（用于 api.setSettings），恢复默认时传写死默认值 */
export function sizeToPatch(
  state: SizeState,
  size: WinSize | null
): Partial<Settings> {
  const f = FIELD[state];
  const resolved = size ?? DEFAULT_SIZE[state];
  return { [f.w]: resolved.w, [f.h]: resolved.h } as Partial<Settings>;
}
