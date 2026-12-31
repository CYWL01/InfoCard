import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { TransSegment } from "../types";
import type {
  CardList,
  ClipboardEntry,
  CompanyCard,
  EntryKind,
  BackupOptions,
  BackupStats,
  BackgroundList,
  ImportResult,
  PasteMode,
  SearchResult,
  Settings,
  ShotInit,
  ShotWindowInfo,
  ShotMonitorInfo,
  PinBounds,
  PinInfo,
  PinRect,
  WatermarkAsset,
  RescanReport,
  OcrDelivery,
} from "../types";
import { withBuiltinWatermarks } from "./watermark-builtin";

export type LogLineEntry = {
  ts: string;
  level: string;
  action: string;
  detail: string;
};

export type StashItem = {
  id: number;
  kind: string;
  text: string | null;
  image_path: string | null;
  files_json: string | null;
  favorite: boolean;
  ord: number;
  created_at: number;
  /** 图片分类：cert / id / bank / license / other（空 = 未分类） */
  image_type: string | null;
  /** 所属分组（0 = 未分组） */
  group_id: number;
};

export type StashGroup = { id: number; name: string; ord: number };

export const api = {
  getEntries: (p: {
    page?: number;
    page_size?: number;
    kind?: EntryKind | "sensitive" | "" | "netdisk";
    favorite_only?: boolean;
    pinned_only?: boolean;
    editable_only?: boolean;
    q?: string;
    tag?: string;
    cursor_pinned?: number;
    cursor_ts?: number;
    cursor_id?: number;
    /** 本地日界毫秒时间戳（闭区间）；由前端按本地时区计算 */
    date_from?: number;
    date_to?: number;
    /** 仅日期面板打开时请求历史日期聚合（历史存在日期 + 每日数量） */
    include_days?: boolean;
  }) =>
    invoke<SearchResult>("get_entries", {
      page: p.page ?? 1,
      pageSize: p.page_size ?? 20,
      kind: p.kind || null,
      favoriteOnly: p.favorite_only ?? false,
      pinnedOnly: p.pinned_only ?? false,
      editableOnly: p.editable_only ?? false,
      q: p.q || null,
      tag: p.tag || null,
      cursorPinned: p.cursor_pinned ?? null,
      cursorTs: p.cursor_ts ?? null,
      cursorId: p.cursor_id ?? null,
      dateFrom: p.date_from ?? null,
      dateTo: p.date_to ?? null,
      includeDays: p.include_days ?? false,
    }),

  /**
   * 历史记录中存在记录的日期 + 每日数量（本地时区 `YYYY-MM-DD`，升序）。
   * 复用 get_entries 的 include_days，不新开 Tauri 命令。
   */
  getHistoryDays: async (): Promise<[string, number][]> => {
    const res = await invoke<SearchResult>("get_entries", {
      page: 1,
      pageSize: 1,
      kind: null,
      favoriteOnly: false,
      pinnedOnly: false,
      editableOnly: false,
      q: null,
      tag: null,
      cursorPinned: null,
      cursorTs: null,
      cursorId: null,
      dateFrom: null,
      dateTo: null,
      includeDays: true,
    });
    return res.days ?? [];
  },

  deleteEntry: (id: number) => invoke<void>("delete_entry", { id }),

  favoriteEntry: (id: number, favorite: boolean) =>
    invoke<void>("favorite_entry", { id, favorite }),

  /** 剪贴板条目置顶（只影响排序，与收藏独立） */
  pinnedEntry: (id: number, pinned: boolean) =>
    invoke<void>("pinned_entry", { id, pinned }),

  clearAll: () => invoke<void>("clear_all"),
  clearSelectedData: (parts: string[]) => invoke<void>("clear_selected_data", { parts }),

  getEntryText: (id: number) => invoke<string | null>("get_entry_text", { id }),

  getEntryContent: (id: number) =>
    invoke<{ kind: string; text: string; html?: string | null; image_path?: string | null; on_top?: boolean }>("get_entry_content", { id }),

  /** 条目级置顶状态：编辑器窗口关掉重开按它恢复 */
  setEntryOnTop: (id: number, on: boolean) => invoke<boolean>("set_entry_on_top", { id, on }),

  /** 公式屏幕键盘：独立窗口，可拖可跨屏，随主窗关 */
  openMathKeyboard: (x?: number, y?: number) => invoke<void>("open_math_keyboard", { x, y }),
  closeMathKeyboard: () => invoke<void>("close_math_keyboard"),

  saveEntryText: (id: number, text: string, html: string | null, lockKind = false) =>
    invoke<number>("save_entry_text", { id, text, html, lockKind }),

  setEntryKind: (id: number, lang: string) =>
    invoke<string>("set_entry_kind", { id, lang }),

  pasteEntry: (id: number, mode: PasteMode = "paste") =>
    invoke<boolean>("paste_entry", { id, mode }),

  // ---------- 资料夹（stash） ----------
  stashList: () => invoke<StashItem[]>("stash_list"),
  stashAddText: (text: string) => invoke<number>("stash_add_text", { text }),
  stashAddEntry: (id: number) => invoke<number>("stash_add_entry", { id }),
  stashAddPaths: (paths: string[], imageType?: string | null) =>
    invoke<number>("stash_add_paths", { paths, imageType: imageType || null }),
  stashGetContent: (id: number) =>
    invoke<{ kind: string; text: string; html: string | null; image_path: string | null }>(
      "stash_get_content",
      { id },
    ),
  stashSetImageType: (id: number, imageType: string) =>
    invoke<void>("stash_set_image_type", { id, imageType }),
  openStashEditor: (id: number) => invoke<void>("open_stash_editor", { id }),
  openStashNew: () => invoke<void>("open_stash_new"),
  closeStashNew: () => invoke<void>("close_stash_new"),
  stashUpdateText: (id: number, text: string) => invoke<void>("stash_update_text", { id, text }),
  stashDelete: (id: number) => invoke<void>("stash_delete", { id }),
  stashReorder: (id: number, ord: number) => invoke<void>("stash_reorder", { id, ord }),
  stashAddMany: (texts: string[]) => invoke<number[]>("stash_add_many", { texts }),
  stashToggleFavorite: (id: number, favorite?: boolean) =>
    invoke<boolean>("stash_toggle_favorite", { id, favorite: favorite ?? null }),
  stashDeleteMany: (ids: number[]) => invoke<number>("stash_delete_many", { ids }),
  stashCopyMany: (ids: number[]) => invoke<number>("stash_copy_many", { ids }),
  stashHistoryDays: () => invoke<[string, number][]>("stash_history_days"),
  // 分组（用户自建，group_id = 0 表示未分组）
  stashGroups: () => invoke<StashGroup[]>("stash_groups"),
  stashGroupCreate: (name: string) => invoke<number>("stash_group_create", { name }),
  stashGroupRename: (id: number, name: string) => invoke<void>("stash_group_rename", { id, name }),
  stashGroupDelete: (id: number) => invoke<void>("stash_group_delete", { id }),
  stashGroupAssign: (ids: number[], groupId: number) =>
    invoke<void>("stash_group_assign", { ids, groupId }),
  getStashHotkey: () => invoke<[string, boolean]>("get_stash_hotkey"),
  setStashHotkey: (binding: string, enabled: boolean) =>
    invoke<void>("set_stash_hotkey", { binding, enabled }),
  getCardHotkey: (kind: 0 | 1) => invoke<[string, boolean]>("get_card_hotkey", { kind }),
  setCardHotkey: (kind: 0 | 1, binding: string, enabled: boolean) =>
    invoke<void>("set_card_hotkey", { kind, binding, enabled }),
  stashPaste: (id: number, mode: PasteMode = "paste") =>
    invoke<boolean>("stash_paste", { id, mode }),

  copyEntry: (id: number) => invoke<boolean>("copy_entry", { id }),

  pasteText: (text: string) => invoke<boolean>("paste_text", { text }),

  recordTarget: () => invoke<void>("record_target"),

  importFiles: (paths: string[]) => invoke<number>("import_files", { paths }),

  addManual: (text: string, kind?: string) =>
    invoke<number>("add_manual_clipboard", { text, kind: kind || null }),

  exportBackup: (options?: BackupOptions) => invoke<string>("export_backup", { options: options ?? null }),
  getBackupStats: () => invoke<BackupStats>("get_backup_stats"),
  cancelBackup: () => invoke<void>("cancel_backup"),
  getLastExportAt: () => invoke<string | null>("get_last_export_at"),
  importBackup: (json: string) => invoke<ImportResult>("import_backup", { json }),

  listBackgrounds: () => invoke<BackgroundList>("list_backgrounds"),
  /** 打开背景图目录，用户可直接往里放图片 */
  openBackgroundFolder: () => invoke<void>("open_background_dir"),
  /** Scan the background folder and register images the user dropped in */
  rescanBackgrounds: () => invoke<RescanReport>("rescan_backgrounds"),
  selectBackground: (id: string, version: number) => invoke<void>("select_background", { id, version }),
  clearBackground: (version: number) => invoke<void>("clear_background", { version }),
  deleteBackground: (id: string, version: number) => invoke<void>("delete_background", { id, version }),
  renameBackground: (id: string, name: string) => invoke<void>("rename_background", { id, name }),
  renameWatermark: (id: string, name: string) => invoke<void>("rename_watermark", { id, name }),

  getSettings: () => invoke<Settings>("get_settings"),
  setSettings: (p: {
    mask_sensitive?: boolean;
    stash_mask_sensitive?: boolean;
    autohide?: boolean;
    winv_takeover?: boolean;
    default_watermark_id?: string;
    default_watermark_mode?: "tile" | "single";
    clipboard_w?: number | null;
    clipboard_h?: number | null;
    infocard_narrow_w?: number | null;
    infocard_narrow_h?: number | null;
    infocard_wide_w?: number | null;
    infocard_wide_h?: number | null;
  }) =>
    invoke<void>("set_settings", {
      maskSensitive: p.mask_sensitive ?? null,
      stashMaskSensitive: p.stash_mask_sensitive ?? null,
      autohide: p.autohide ?? null,
      winvTakeover: p.winv_takeover ?? null,
      defaultWatermarkId: p.default_watermark_id ?? null,
      defaultWatermarkMode: p.default_watermark_mode ?? null,
      clipboardW: p.clipboard_w ?? null,
      clipboardH: p.clipboard_h ?? null,
      infocardNarrowW: p.infocard_narrow_w ?? null,
      infocardNarrowH: p.infocard_narrow_h ?? null,
      infocardWideW: p.infocard_wide_w ?? null,
      infocardWideH: p.infocard_wide_h ?? null,
    }),

  setAutostart: (enable: boolean) => invoke<boolean>("set_autostart", { enable }),
  /** 贴图吸附窗口边缘开关（默认开） */
  setPinSnapEnabled: (enable: boolean) => invoke<void>("set_pin_snap_enabled", { enable }),
  getPinSnapEnabled: () => invoke<boolean>("get_pin_snap_enabled"),

  listCards: () => invoke<CardList>("list_cards"),
  getCard: (id: number) => invoke<CompanyCard | null>("get_card", { id }),
  saveCard: (card: CompanyCard) => invoke<number>("save_card", { card }),
  deleteCard: (id: number) => invoke<void>("delete_card", { id }),

  setMainSize: (w: number, h: number) => invoke<void>("set_main_size", { width: w, height: h }),
  setNarrow: (w = 431, h = 808) => invoke<void>("set_narrow", { width: w, height: h }),
  setWide: (w = 1180, h = 800) => invoke<void>("set_wide", { width: w, height: h }),
  /** 设置窗保存/恢复默认后：通知主窗在该状态时立即应用尺寸（不依赖 localStorage 当前状态） */
  applyMainSizeForState: (state: string, w: number, h: number) =>
    invoke<void>("apply_main_size_for_state", { state, width: w, height: h }),
  /** 标题栏拖动开始：拖动期间禁止失焦自动隐藏（鼠标松开后后端自动解除） */
  beginMainDrag: () => invoke<void>("begin_main_drag"),
  /** 主窗口拖动后实时把当前尺寸广播给设置窗（state: clipboard / infocard_narrow / infocard_wide） */
  reportWinSize: (state: string, w: number, h: number) =>
    invoke<void>("report_win_size", { state, width: w, height: h }),
  /** force=true：粘贴完成后的强制收起（跳过置顶/刚改尺寸等豁免），保证“粘完即消失” */
  hideWindow: (force = false) => invoke<void>("hide_main_window", { force }),
  getEntry: (id: number) => invoke<import("../types").ClipboardEntry | null>("get_entry", { id }),
  openSettings: () => invoke<void>("open_settings"),
  getShortcuts: () => invoke<[string, string]>("get_shortcuts"),
  setShortcuts: (shot: string, show: string) => invoke<void>("set_shortcuts", { shot, show }),
  /** 五个热键的开关状态 */
  getHotkeyStates: () =>
    invoke<{
      shot: boolean;
      show: boolean;
      stash: boolean;
      card: boolean;
      card_wide: boolean;
      alt_paste: boolean;
      pin: boolean;
    }>("get_hotkey_states"),
  setHotkeyEnabled: (
    kind: "shot" | "show" | "stash" | "card" | "cardwide" | "altpaste" | "pin",
    enabled: boolean
  ) => invoke<void>("set_hotkey_enabled", { kind, enabled }),
  /** 隐藏/显示所有贴图的快捷键（默认 Ctrl+O，一个键双向切换） */
  getPinShortcut: () => invoke<string>("get_pin_shortcut"),
  setPinShortcut: (shortcut: string, enabled: boolean) =>
    invoke<void>("set_pin_shortcut", { shortcut, enabled }),
  /** 写入 Alt+数字快速粘贴的 10 个键位（空字符串 = 该位停用） */
  setAltPasteKeys: (keys: string[], enabled: boolean) =>
    invoke<void>("set_alt_paste_keys", { keys, enabled }),
  /** 把当前可见列表（含筛选）的 id 顺序同步给后端，Alt+1~Alt+0 按它定位 */
  setPasteOrder: (ids: number[]) => invoke<void>("set_paste_order", { ids }),
  setHotkeysSuspended: (v: boolean) => invoke<void>("set_hotkeys_suspended", { v }),
  hideSettings: () => invoke<void>("hide_settings"),
  toggleTopmost: () => invoke<boolean>("toggle_topmost"),
  getTopmost: () => invoke<boolean>("get_topmost"),
  rebuildIndex: () => invoke<void>("rebuild_search_index"),
  reclassifyAll: () => invoke<number>("reclassify_all"),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  openManual: () => invoke<void>("open_manual"),
  /** 日志目录绝对路径（设置页「数据与日志」显示 + 打开） */
  getLogDir: () => invoke<string>("get_log_dir"),
  /** 导出图片的真实落点目录：安装目录\exports\（不可写时回退数据目录\exports\） */
  getExportDir: () => invoke<string>("get_export_dir"),
  /** 在资源管理器中打开真实导出目录（不存在则创建），返回实际路径 */
  openExportDir: () => invoke<string>("open_export_dir"),
  /** 在资源管理器里打开一个已存在的目录 */
  openDir: (path: string) => invoke<void>("open_dir", { path }),
  /** 在资源管理器里打开当前数据根（内含 说明.txt / 说明.html 讲清每个目录用途） */
  openDataDir: () => invoke<void>("open_data_dir"),
  /** 直接打开数据目录里的「说明.html」（讲清每个子目录用途；没有 html 时退回 说明.txt） */
  openDataReadme: () => invoke<void>("open_data_readme"),
  /** 检查 GitHub Release 是否比当前版本新（只比对，不下载） */
  checkUpdate: () =>
    invoke<{
      ok: boolean;
      newer: boolean;
      current: string;
      latest: string;
      url: string;
      message: string | null;
    }>("check_update"),
  getImageEdgeColor: (path: string) => invoke<string>("get_image_edge_color", { path }),
  getAllTags: () => invoke<[string, number][]>("get_all_tags"),
  /** R7：打开/唤醒 OCR 结果窗口并投递结果（新旧载荷联合类型） */
  ocrOpenResult: (payload: OcrDelivery) =>
    invoke<void>("ocr_open_result", { doc: JSON.stringify(payload) }),
  /** R7：结果窗口拉取投递内容（读取即清空） */
  ocrTakeResult: () => invoke<string | null>("ocr_take_result"),
  /** VLM 大模型 OCR（Xiaomi-OCR-0，本地离线）：source 为文件路径或 data URL；requestId 用于过滤进度 */
  ocrVlmRecognize: (
    source: string,
    mode?: "text" | "table" | "markdown" | "faithful",
    requestId?: string,
  ) =>
    invoke<import("../types").OcrDoc>("ocr_vlm_recognize", { source, mode, request_id: requestId ?? null }),

  /** ---- OCR 落盘缓存（任务三）---- */
  ocrCacheGet: (key: string) => invoke<string | null>("ocr_cache_get", { key }),
  ocrCachePut: (key: string, payload: string, route: "vlm" | "det-rec") =>
    invoke<void>("ocr_cache_put", { key, payload, route }),
  ocrCacheClear: () => invoke<void>("ocr_cache_clear"),
  ocrCacheStats: () => invoke<{ entries: number; sourceBytes: number }>("ocr_cache_stats"),
  /** 截图原图落盘到缓存目录，返回可持久化路径（供刷新源图使用） */
  saveOcrSourceImage: (dataUrl: string) => invoke<string>("save_ocr_source_image", { data_url: dataUrl }),
  ocrVlmStatus: () => invoke<boolean>("ocr_vlm_status"),
  /** OCR 组件是否装齐（运行时 + 选定的一套模型），用于设置页区分「未加载」与「未安装」 */
  ocrVlmFilesReady: () => invoke<boolean>("ocr_vlm_files_ready"),
  /** 「模型」分区用的完整 OCR 模型状态 */
  ocrVlmInfo: () =>
    invoke<{
      runtime_ready: boolean;
      files_ready: boolean;
      running: boolean;
      builtin: boolean;
      model: string;
      model_path: string;
      mmproj: string;
      mmproj_path: string;
      model_mb: number;
      fallback: boolean;
    }>("ocr_vlm_info"),
  /** 指定自定义 OCR 模型（主权重 + mmproj 必须成对） */
  ocrVlmSetModel: (model: string, mmproj: string) =>
    invoke<void>("ocr_vlm_set_model", { model, mmproj }),
  ocrVlmClearModel: () => invoke<void>("ocr_vlm_clear_model"),
  ocrVlmUnload: () => invoke<void>("ocr_vlm_unload").catch(() => {}),
  ocrVlmCancel: () => invoke<void>("ocr_vlm_cancel").catch(() => {}),
  /** Check the official Xiaomi-OCR-0 upstream for a possible newer commit / release (hint only) */
  ocrModelCheckUpdate: () =>
    invoke<{
      ok: boolean;
      has_update: boolean;
      current: string;
      latest: string;
      latest_date: string;
      url: string;
      hf_url: string;
      builtin_model: string;
      builtin_mmproj: string;
      builtin_model_sha256: string;
      builtin_mmproj_sha256: string;
      builtin_bytes: number;
      message: string;
    }>("ocr_model_check_update"),
  /** 智能整理组件状态（是否已选模型 / 引擎是否在跑） */
  textAiStatus: () =>
    invoke<{ installed: boolean; running: boolean; model: string; model_mb: number; builtin: boolean }>(
      "text_ai_status",
    ),
  /** 指定本地 GGUF 模型（null = 清除） */
  textAiSetModel: (path: string | null) =>
    invoke<void>("text_ai_set_model", { path }),
  /** 把文本整理成结构化 JSON 字符串（前端再解析校验） */
  textAiStructurize: (text: string) =>
    invoke<string>("text_ai_structurize", { text }),
  textAiUnload: () => invoke<void>("text_ai_unload").catch(() => {}),
  /** 翻译（本地模型，中英双向；target 不传 = 自动判向）
   *  返回按段结构：原文与译文逐段对应，前端据此切换与重翻，不再靠整段字符串对齐 */
  translateText: (text: string, target?: "auto" | "zh" | "en") =>
    invoke<{
      text: string;
      chunks: number;
      target: string;
      failed: number[];
      segments: TransSegment[];
    }>("translate_text", {
      text,
      target: target && target !== "auto" ? target : null,
    }),
  /** 结构化翻译：只翻文字单元，文档结构（表格行列/合并/列宽/样式）原样保留 */
  translateUnits: (units: { id: string; text: string; ctx?: string }[], target?: "auto" | "zh" | "en") =>
    invoke<{
      units: { id: string; text: string; status: string }[];
      target: string;
      failed: string[];
    }>("translate_units", {
      units,
      target: target && target !== "auto" ? target : null,
    }),
  /** 术语表（数据目录下的 glossary.txt） */
  translateGlossaryInfo: () =>
    invoke<{ path: string; lines: number; mtime: number; exists: boolean }>(
      "translate_glossary_info",
    ),
  translateGlossaryOpen: () => invoke<void>("translate_glossary_open"),
  translateGlossaryReload: () =>
    invoke<{ path: string; lines: number; mtime: number; exists: boolean }>(
      "translate_glossary_reload",
    ),
  translateGlossaryReset: () =>
    invoke<{ path: string; lines: number; mtime: number; exists: boolean }>(
      "translate_glossary_reset",
    ),
  /** 导入本地 GGUF 当翻译模型（结构校验 + 三句试译；force=true 强制启用） */
  textAiImportModel: (path: string, force = false) =>
    invoke<{
      ok: boolean;
      chat_template: boolean;
      name: string;
      size_mb: number;
      items: { src: string; out: string; ok: boolean; note: string }[];
      reason: string;
      applied: boolean;
    }>("text_ai_import_model", { path, force }),
  /** 只重翻指定的文档单元 */
  translateRetryUnits: (
    units: { id: string; text: string }[],
    ids: string[],
    target?: "zh" | "en",
  ) =>
    invoke<{
      units: { id: string; text: string; status: string }[];
      target: string;
      failed: string[];
    }>("translate_retry_units", { units, ids, target: target ?? null }),
  /** 只重翻指定的段号（1 起） */  translateRetrySegments: (
    segments: TransSegment[],
    indices: number[],
    target?: "zh" | "en",
  ) =>
    invoke<{
      text: string;
      chunks: number;
      target: string;
      failed: number[];
      segments: TransSegment[];
    }>("translate_retry_segments", { segments, indices, target: target ?? null }),
  /** 预热：打开编辑器时后台加载模型，点翻译不用再等冷启动 */
  translatePrewarm: () => invoke<void>("translate_prewarm").catch(() => {}),
  /** 推理后端：现在用显卡还是 CPU、为什么这么选 */
  engineInfo: () =>
    invoke<{
      backend: "cuda" | "vulkan" | "cpu";
      device: string;
      reason: string;
      runtime_gpu: boolean;
      runtime_cuda: boolean;
      runtime_vulkan: boolean;
      force_cpu: boolean;
      devices: { id: string; name: string; backend: string; total_mb: number; free_mb: number; discrete: boolean }[];
      hybrid: boolean;
      multi_gpu: boolean;
      cpu_threads: number;
      model_mb: number;
      vram_free_mb: number;
      ram_total_mb: number;
      ram_avail_mb: number;
    }>("engine_info"),
  engineSetForceCpu: (force: boolean) => invoke<void>("engine_set_force_cpu", { force }),
  engineRedetect: () => invoke<void>("engine_redetect"),
  /** 可选模型清单（内置 / 可下载） */
  modelCatalog: () =>
    invoke<
      {
        id: string;
        name: string;
        params: string;
        quant: string;
        file: string;
        size_mb: number;
        size_bytes: number;
        tier: string;
        homepage: string;
        hf_url: string;
        hardware: string;
        note: string;
        source: string;
        mirror: string;
        sources: { id: string; label: string; mirror: string; note: string }[];
        downloaded: boolean;
        active: boolean;
        bundled: boolean;
        bundled_present: boolean;
        path: string;
      }[]
    >("model_catalog"),
  /** 下载（按来源 id 选择魔搭 / HuggingFace，断点续传）；返回本地路径 */
  modelDownload: (id: string, source?: string) =>
    invoke<string>("model_download", { id, source: source ?? null }),
  modelDownloadCancel: () => invoke<void>("model_download_cancel").catch(() => {}),
  modelDownloadState: () => invoke<string | null>("model_download_state").catch(() => null),
  /** 模型目录所在磁盘剩余空间（MB），下载前只做提示不阻止 */
  modelDiskFree: () => invoke<number>("model_disk_free").catch(() => 0),
  /** 切换到某个模型（会自动卸载旧引擎） */
  modelUse: (id: string) => invoke<void>("model_use", { id }),
  modelRemove: (id: string) => invoke<void>("model_remove", { id }),
  /** OCR 模型下载选项：默认完整包（含运行时）+ 社区新版（仅权重） */
  ocrOptions: () =>
    invoke<
      {
        id: string;
        name: string;
        subtitle: string;
        size_mb: number;
        size_bytes: number;
        sources: { id: string; label: string; mirror: string; note: string }[];
        installed: boolean;
        active: boolean;
        requires_runtime: boolean;
        runtime_ready: boolean;
        pros: string;
        cons: string;
        note: string;
        model_path: string;
        mmproj_path: string;
      }[]
    >("ocr_options"),
  /** 下载 OCR 模型：id = ocr-default / ocr-community */
  ocrDownload: (id: string, source?: string) =>
    invoke<string>("ocr_download", { id, source: source ?? null }),
  ocrCommunityRemove: () => invoke<void>("ocr_community_remove"),
  /** 取消正在排队/进行的翻译（当前块结束后生效） */
  translateCancel: () => invoke<void>("translate_cancel").catch(() => {}),
  /** 把一段文本送进编辑器并立即翻译（图片/截图需先 OCR 拿到文本） */
  editorTranslateText: (text: string, target?: "auto" | "zh" | "en") =>
    invoke<void>("editor_translate_text", {
      text,
      target: target && target !== "auto" ? target : null,
    }),
  /** 编辑器取走待翻译文本（读取即清空） */
  editorTakeTranslate: () => invoke<string | null>("editor_take_translate"),
  ocrCopyText: (text: string) => invoke<void>("ocr_copy_text", { text }),
  /** 按格式写剪贴板：plain 纯文本 / html 富文本（表格自动分列） */
  ocrCopyRich: (plain: string, html: string) =>
    invoke<void>("ocr_copy_rich", { plain, html }),
  /** 导出落盘：前端「另存为」拿到路径后传入，后端写入；不传则回退下载目录 */
  saveExportFile: (filename: string, dataB64: string, targetPath?: string) =>
    invoke<string>("save_export_file", { filename, dataB64, targetPath: targetPath ?? null }),
  logLine: (msg: string) => invoke<void>("log_line", { msg }).catch(() => {}),
  logEvent: (tag: string, detail: string) => invoke<void>("log_event", { tag, detail }).catch(() => {}),
  /** 读取最近 N 条操作日志（时间倒序） */
  getLogs: (limit = 300) => invoke<LogLineEntry[]>("get_logs", { limit }),
  /** 清空全部日志 */
  clearLogs: () => invoke<void>("clear_logs"),

  startShot: (mode: "region" | "full") => invoke<void>("start_shot", { mode }),
  shotReady: () => invoke<void>("shot_ready"),
  takeShotInit: () => invoke<ShotInit | null>("take_shot_init"),
  finishShot: (p: { x: number; y: number; width: number; height: number }) =>
    invoke<[number, number]>("finish_shot", p),
  finishShotImage: (data: string) => invoke<void>("finish_shot_image", { data }),
  /**
   * 导出完成后立刻丢弃后端缓存的冻结帧原始像素（含解码后的 RgbaImage）。
   * 不等整个会话复位：任何时刻内存里都不该同时留着「原图 + 已打码结果」。
   */
  dropShotFrame: () => invoke<void>("drop_shot_frame").catch(() => {}),
  longScrollBegin: (p: {
    x: number;
    y: number;
    w: number;
    h: number;
    buttons: {
      confirm: { x: number; y: number; w: number; h: number };
      cancel: { x: number; y: number; w: number; h: number };
    };
  }) => invoke<void>("long_scroll_begin", p),
  longScrollEnd: () => invoke<void>("long_scroll_end").catch(() => {}),
  cancelShot: () => invoke<void>("cancel_shot"),
  listShotWindows: () => invoke<ShotWindowInfo[]>("list_shot_windows"),
  listShotMonitors: () => invoke<ShotMonitorInfo[]>("list_shot_monitors"),
  // 内置徽标（带/不带副标）+ 用户资源：截图、贴图、设置页共用同一份列表
  listWatermarks: async () =>
    withBuiltinWatermarks(await invoke<WatermarkAsset[]>("list_watermarks")),
  /** 打开水印资源目录，用户可直接往里放 PNG / SVG */
  openWatermarkFolder: () => invoke<void>("open_watermark_dir"),
  /** 扫描水印目录，把用户新丢进去的文件补进资源库 */
  rescanWatermarks: () => invoke<RescanReport>("rescan_watermarks"),
  saveTextWatermark: (name: string, text: string) =>
    invoke<WatermarkAsset>("save_text_watermark", { name, text }),
  saveImageWatermark: (name: string, dataUrl: string) =>
    invoke<WatermarkAsset>("save_image_watermark", { name, dataUrl }),
  deleteWatermark: (id: string) => invoke<void>("delete_watermark", { id }),
  getLastToast: () => invoke<[string, string] | null>("get_last_toast"),
  showToast: (message: string, kind = "info") =>
    invoke<void>("show_toast", { message, kind }),
  setAppIcon: (force = false) =>
    invoke<void>("set_app_icon", { palette: "", force }),

  // ---- 条目编辑器 独立窗口（图片双击直接贴图，无预览窗）----
  openEntryEditor: (id: number) => invoke<void>("open_entry_editor", { id }),
  editorTakeTarget: () => invoke<number | null>("editor_take_target"),
  closeEntryEditor: () => invoke<void>("close_entry_editor").catch(() => {}),
  /** 一次性注入各类型测试历史（供验收） */
  seedTestEntries: () => invoke<number>("seed_test_entries"),

  // ---- 贴图浮窗（截图“贴到桌面”）----
  /** 创建一个贴图窗口；`rect` 为物理像素（截图选区坐标），省略则 1:1 居中。返回窗口 label。 */
  showPin: (image: string, rect: PinRect = {}) =>
    invoke<string>("show_pin", {
      image,
      x: rect.x ?? null,
      y: rect.y ?? null,
      width: rect.width ?? null,
      height: rect.height ?? null,
    }),
  /** 贴出短文本为可点击、可编辑的文字贴图（无窗口迷你编辑器） */
  showNotePin: (text: string, entryId?: number | null) =>
    invoke<string>("show_note_pin", { entryId: entryId ?? null, text }),
  /** 文字贴图编辑保存：回写原剪贴板条目并更新贴图文本；返回更新后的条目 id（原条目已删为 null） */
  savePinNote: (label: string, text: string) =>
    invoke<number | null>("save_pin_note", { label, text }),
  /** 复制文字贴图的文本到系统剪贴板 */
  copyPinText: (label: string) => invoke<boolean>("copy_pin_text", { label }),
  /** 保存前端渲染好的导出 PNG 到「图片\InfoCard」 */
  saveTextImage: (data: string) => invoke<string>("save_export_png", { data }),
  getPinInfo: (label: string) => invoke<PinInfo>("get_pin_info", { label }),
  /** 把标注烘焙图（data URL）落盘并直接替换当前显示图（单图模型） */
  setPinAnnotation: (label: string, data: string) =>
    invoke<PinInfo>("set_pin_annotation", { label, data }),
  /** R5：软磁吸目标（工作区 + 其他贴图 + 其他窗口） */
  listSnapTargets: (label: string) =>
    invoke<import("../types").SnapTargets>("list_snap_targets", { label }),
  /** PinPage 挂载/图片就绪后调用：显示窗口（不抢焦点） */
  pinReady: (label: string) => invoke<void>("pin_ready", { label }),
  getPinBounds: (label: string) => invoke<PinBounds>("get_pin_bounds", { label }),
  setPinBounds: (label: string, b: PinBounds) =>
    invoke<void>("set_pin_bounds", { label, x: b.x, y: b.y, width: b.width, height: b.height }),
  closePin: (label: string) => invoke<void>("close_pin", { label }),
  hideAllPins: () => invoke<void>("hide_all_pins"),
  /** 恢复显示所有贴图（按隐藏前的位置与尺寸，不抢焦点） */
  showAllPins: () => invoke<void>("show_all_pins"),
  /** Ctrl+O 的落点：全部隐藏 ↔ 全部显示，返回切换后是否隐藏 */
  toggleAllPins: () => invoke<boolean>("toggle_all_pins"),
  closeAllPins: () => invoke<void>("close_all_pins"),
  copyPinImage: (label: string) => invoke<boolean>("copy_pin_image", { label }),
  /** 保存到 图片\InfoCard\InfoCard_<时间>.png，返回完整路径 */
  savePinImage: (label: string) => invoke<string>("save_pin_image", { label }),
  /** 弹出独立置顶的贴图右键菜单（x/y 为物理屏幕坐标） */
  openPinMenu: (label: string, x: number, y: number) =>
    invoke<void>("open_pin_menu", { label, x, y }),
  closePinMenu: () => invoke<void>("close_pin_menu").catch(() => {}),
  pinMenuTarget: () => invoke<string | null>("pin_menu_target"),
  /** 菜单动作由后端按 target 精确投递到贴图窗（前端跨窗 emit 不可靠） */
  pinMenuAction: (action: string, tool?: string, value?: number) =>
    invoke<void>("pin_menu_action", { action, tool: tool ?? null, value: value ?? null }),
};

export const toLocalUrl = (p: string): string => {
  return convertFileSrc(p);
};

/** 把用户导入的背景图存到应用数据目录，返回绝对路径；version 用于跨窗缓存失效 */
export const saveBackgroundImage = (data_b64: string, ext: string, version: number, name?: string) =>
  invoke<string>("save_background_image", { dataB64: data_b64, ext, version, name: name ?? null });

export const clearBackgroundImage = (version: number) =>
  invoke<void>("clear_background_image", { version });

/** 编辑器插图：落盘到 images 目录，返回相对 key */
export const saveEditorImage = (dataB64: string, ext: string) =>
  invoke<string>("save_editor_image", { dataB64: dataB64, ext });

/** 按 key 读取编辑器插图，返回 dataURL（供导出内联） */
export const readEditorImage = (key: string) =>
  invoke<string>("read_editor_image", { key });

/** 当前数据根（安装根 data\ 或设置里指定的绝对路径） */
export const getDataRoot = () => invoke<string>("get_data_root");

/** 设置自定义数据根；空字符串 = 回到安装根 data\。重启后生效 */
export const setDataRoot = (path: string) => invoke<string>("set_data_root", { path });

export function onClipboardUpdated(cb: () => void): () => void {
  let un: (() => void) | null = null;
  let disposed = false;
  void listen("clipboard-updated", cb).then((fn) => {
    // The component may unmount before listen() resolves; release the
    // subscription immediately instead of leaking it.
    if (disposed) {
      fn();
      return;
    }
    un = fn;
  });
  return () => {
    disposed = true;
    if (un) {
      un();
      un = null;
    }
  };
}
