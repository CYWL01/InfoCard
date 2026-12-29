export type EntryKind =
  | "text"
  | "rich"
  | "rtf"
  | "image"
  | "file"
  | "url"
  | "email"
  | "phone"
  | "code"
  | "token"
  | `code:${string}`;

/**
 * 网盘分享链接的独立类型（不是普通 link）。
 *
 * 注意：目前 `EntryItem.kindIcons/kindLabel` 仍按 EntryKind 穷举，网盘 badge 由
 * Lead 在 EntryItem 中接入；为避免跨人冲突，这里先不并入 `EntryKind`，
 * 而是单独导出给 store/api/filter 使用。EntryItem 接好后可合并进 EntryKind。
 */
export const NETDISK_KIND = "netdisk" as const;
export type NetdiskKind = typeof NETDISK_KIND;
/** 剪贴板条目在 UI/API 层可出现的全部类型（含网盘） */
export type AnyEntryKind = EntryKind | NetdiskKind;

export const isCodeKind = (k: AnyEntryKind): k is "code" | `code:${string}` =>
  k === "code" || k.startsWith("code:");

export const codeLang = (k: AnyEntryKind): string | null => (k.startsWith("code:") ? k.slice(5) : null);

export interface ClipboardEntry {
  id: number;
  kind: EntryKind;
  text?: string;
  html?: string;
  image_path?: string;
  files?: string[];
  file_names?: string[];
  source: string;
  ts: number;
  favorite: boolean;
  /** 列表置顶：只影响排序（置顶优先），与收藏是两个独立标记 */
  pinned: boolean;
  size: number;
  snippet: string;
  tags: string[];
}

export interface SearchResult {
  entries: ClipboardEntry[];
  total: number;
  page: number;
  page_size: number;
  elapsed_ms: number;
  kinds: [string, number][];
  /** 全库已置顶 / 已收藏的条目数（不受筛选影响）：筛选栏据此决定那两颗标记 chip 是否出现 */
  pinned_count: number;
  favorite_count: number;
  /**
   * 仅 `get_entries(include_days=true)` 返回：历史记录中存在的日期（本地时区
   * `YYYY-MM-DD`，升序）+ 当日数量。日期筛选面板用它只突出有记录的日期。
   */
  days?: [string, number][];
}

/** 剪贴板日期筛选区间（毫秒时间戳，已按本地日界展开为闭区间） */
export interface DateRange {
  from: number;
  to: number;
}

export type PasteMode = "paste" | "path" | "filename" | "file";

export interface Settings {
  mask_sensitive: boolean;
  /** 资料区（资料夹）默认打码 */
  stash_mask_sensitive: boolean;
  autohide: boolean;
  winv_takeover: boolean;
  /** 智能整理所用本地 GGUF 模型路径（空 = 未安装组件） */
  text_ai_model?: string;
  /** OCR 自定义主模型 / 视觉投影（空 = 用随包内置） */
  ocr_vlm_model?: string;
  ocr_vlm_mmproj?: string;
  autostart: boolean;
  /** 默认水印资源 id（截图与贴图共用；空字符串 = 内置徽标，带副标） */
  default_watermark_id: string;
  /** 默认水印模式（截图与贴图共用）：tile = 文档式平铺 / single = 单独一个 */
  default_watermark_mode: "tile" | "single";
  /** 窗口尺寸（逻辑像素，平铺字段，缺省用写死默认） */
  clipboard_w?: number | null;
  clipboard_h?: number | null;
  infocard_narrow_w?: number | null;
  infocard_narrow_h?: number | null;
  infocard_wide_w?: number | null;
  infocard_wide_h?: number | null;
  /** 资料夹热键（默认 Win+W）与启用开关 */
  stash_shortcut: string;
  stash_shortcut_enabled: boolean;
  /** 信息卡片热键（窄版默认 Alt+W / 宽版默认 Alt+E）与启用开关 */
  card_shortcut: string;
  card_shortcut_enabled: boolean;
  card_wide_shortcut: string;
  card_wide_shortcut_enabled: boolean;
  /** Alt+数字快速粘贴：10 个键位（第 1~10 条），空字符串 = 该位停用 */
  alt_paste_keys?: string[];
  alt_paste_enabled?: boolean;
  /** 隐藏/显示所有贴图的热键（默认 Ctrl+O）与启用开关 */
  pin_shortcut?: string;
  pin_shortcut_enabled?: boolean;
  /** 贴图拖到屏幕/窗口边缘时自动吸附 */
  pin_snap_enabled?: boolean;
}

export interface ShotInit {
  path: string;
  /** 内存直传的冻结帧 JPEG data URL；为空时回退 path 文件 URL */
  data_url?: string;
  width: number;
  height: number;
  x: number;
  y: number;
  scale: number;
  /** Cursor position at activation (physical pixels, virtual screen coords) */
  cursor_x?: number;
  cursor_y?: number;
}

/**
 * 可截图窗口（后端 list_shot_windows 返回）
 *
 * 几何字段均为**物理像素**，虚拟屏幕坐标（多屏可为负数），与 ShotInit 的显示器几何同一坐标系：
 * 覆盖层内 CSS 坐标 = (x - init.x) / init.scale、(y - init.y) / init.scale。
 * id/title/app_name 为旧字段，保持兼容。
 */
export interface ShotWindowInfo {
  id: number;
  title: string;
  app_name: string;
  /** 窗口左上角 X（物理像素，虚拟屏幕坐标） */
  x: number;
  /** 窗口左上角 Y（物理像素，虚拟屏幕坐标） */
  y: number;
  /** 窗口宽度（物理像素） */
  w: number;
  /** 窗口高度（物理像素） */
  h: number;
}

/** 显示器几何（物理像素，虚拟屏幕坐标）：整屏含任务栏，work_* 为不含任务栏的工作区 */
export interface ShotMonitorInfo {
  x: number;
  y: number;
  w: number;
  h: number;
  work_x: number;
  work_y: number;
  work_w: number;
  work_h: number;
  /** 光标所在显示器 */
  cursor: boolean;
}

/** 设置窗口管理的水印资源（文字 / 图片） */
export interface WatermarkAsset {
  id: string;
  name: string;
  kind: "text" | "image";
  text?: string | null;
  file?: string | null;
  /** 仅 list_watermarks 返回：图片 data URL（PNG / SVG） */
  data_url?: string | null;
}

/** rescan_watermarks / rescan_backgrounds 的扫描结果 */
export interface RescanReport {
  added: number;
  removed: number;
  /** 未导入的文件及原因，供设置页在分区下方黄字提示 */
  skipped: string[];
}

export interface ImportFailure {
  index: number;
  name: string;
  reason: string;
}

export interface ImportResult {
  added: number;
  updated?: number;
  skipped: number;
  cards_added?: number;
  cards_updated?: number;
  failed?: number;
  failures?: ImportFailure[];
  /** v5：资料夹 */
  stash_added?: number;
  stash_skipped?: number;
  stash_failed?: number;
}

export interface BackupOptions {
  entries: boolean;
  cards: boolean;
  watermarks: boolean;
  background: boolean;
  /** v5：资料夹（条目 + 顺序/星标/排版） */
  stash?: boolean;
  /** 资料夹排版偏好随备份带走（后端只透传，恢复由前端应用） */
  stash_layout?: "list" | "grid";
}

/** 背景图库单张（V3） */
export interface BackgroundAsset {
  id: string;
  file: string;
  size: number;
  /** 用户可重命名的显示名 */
  name: string;
  added_at: number;
  path: string;
}

export interface BackgroundList {
  items: BackgroundAsset[];
  selected_id: string;
}

/** 备份面板统计（V3） */
export interface SubStat {
  key: string;
  label: string;
  count: number;
  bytes: number;
}

export interface CategoryStat {
  count: number;
  bytes: number;
  parts: SubStat[];
}

export interface BackupStats {
  entries: CategoryStat;
  cards: CategoryStat;
  watermarks: CategoryStat;
  background: CategoryStat;
  stash: CategoryStat;
}

/** 导出进度事件负载 */
export interface BackupProgress {
  phase: "start" | "entries" | "done" | "cancelled" | "warning";
  done?: number;
  total?: number;
  percent?: number;
  message?: string;
}

export interface CompanyInfo {
  name: string;
  credit_code: string;
  credit_code_short: string;
  legal_person: string;
  address: string;
  registered_capital: string;
  establish_date: string;
  status: string;
  scope: string;
  registration_authority: string;
  company_type: string;
  approval_date: string;
  industry: string;
}

export interface LegalPersonInfo {
  name: string;
  id_card: string;
  position: string;
  phone: string;
  address: string;
}

export interface Shareholder {
  name: string;
  ratio: string;
  amount: string;
  method: string;
  type: string;
  date: string;
}

export interface FinanceInfo {
  registered_capital: string;
  paid_capital: string;
  annual_report: string;
}

export interface ChangeRecord {
  date: string;
  item: string;
  before: string;
  after: string;
}

export interface CompanyCard {
  id?: number;
  company: CompanyInfo;
  legal_person?: LegalPersonInfo;
  shareholders: Shareholder[];
  finance?: FinanceInfo;
  history: ChangeRecord[];
  relations?: unknown;
}

export interface CardList {
  cards: CompanyCard[];
  total: number;
}

export const emptyCompany = (): CompanyInfo => ({
  name: "",
  credit_code: "",
  credit_code_short: "",
  legal_person: "",
  address: "",
  registered_capital: "",
  establish_date: "",
  status: "存续",
  scope: "",
  registration_authority: "",
  company_type: "有限责任公司",
  approval_date: "",
  industry: "",
});

export const emptyCard = (): CompanyCard => ({
  company: emptyCompany(),
  legal_person: {
    name: "",
    id_card: "",
    position: "",
    phone: "",
    address: "",
  },
  shareholders: [],
  finance: { registered_capital: "", paid_capital: "", annual_report: "" },
  history: [],
});

/* =========================================================
   贴图浮窗（pin）—— 截图“贴到桌面”
   ========================================================= */

/** 单个贴图窗口的信息（后端 get_pin_info 返回） */
export interface PinInfo {
  /** 窗口 label：pin-<n>（前端用 getCurrentWindow().label 自取） */
  label: string;
  /** 当前显示图的绝对路径（单图模型：标注后即为标注版） */
  path: string;
  /** CSS 阴影留白（逻辑像素，与 pin.css 的 --pin-pad 一致） */
  pad: number;
  /** "image" = 图片贴图；"note" = 可点击可编辑的文字贴图（无窗口迷你编辑器） */
  kind?: "image" | "note";
  /** 文字贴图当前文本 */
  text?: string | null;
  /** 文字贴图来源剪贴板条目 id（原条目被删后为空） */
  entry_id?: number | null;
}

/** R5 软磁吸矩形（物理像素） */
export interface SnapRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** R5 软磁吸目标 */
export interface SnapTargets {
  work_area: SnapRect;
  pins: SnapRect[];
  windows: SnapRect[];
}

/** 贴图窗口位置/尺寸（物理像素；与截图选区几何同一坐标系） */
export interface PinBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** show_pin 的可选几何参数（物理像素；省略时 1:1 尺寸并居中） */
export interface PinRect {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

/* =========================================================
   OCR（R7）—— 结构化结果
   ========================================================= */

/** OCR 识别行（包围盒为图片物理像素） */
export interface OcrLine {
  text: string;
  score: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** OCR 结构化结果（后端 ocr_image_doc / ocr_data_url_doc 返回，不写剪贴板） */
export interface OcrDoc {
  text: string;
  lang: string;
  lines: OcrLine[];
}

/** VLM 识别模式 */
export type OcrMode = "text" | "table" | "markdown" | "faithful";

/** 可还原的源图引用：本地 path / 原始 dataUrl / 落盘原图路径 */
export interface OcrSourceRef {
  /** path：本地文件路径；dataUrl：原始 data URL；cachePath：落盘缓存原图路径 */
  kind: "path" | "dataUrl" | "cachePath";
  value: string;
}

/** det/rec 归一化框坐标（物理像素归一化，0–1） */
export interface OcrBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * OCR 投递包装载荷：新格式为 `{ doc, sourceRef, cacheKey, mode, box }`，
 * 旧格式为直接 `OcrDoc`（兼容由前端解析层处理）。
 */
export interface OcrPayload {
  doc: OcrDoc;
  sourceRef?: OcrSourceRef | null;
  cacheKey?: string;
  mode?: OcrMode;
  box?: OcrBox | null;
  /** 空占位标记：识别中，仅用于占住来源 / 显示进度，不是正式结果 */
  pending?: boolean;
  /** 本次识别请求 ID：编辑器据此过滤进度事件（外部投递与本地刷新共用） */
  requestId?: string;
}

/** 投递载荷联合类型：旧 OcrDoc / 新包装结构 */
export type OcrDelivery = OcrDoc | OcrPayload;
/** 一段原文对应的译文。`cont` = 该段是上一段的续写（长段被切开），拼接时用空行还是换行 */
export interface TransSegment {
  i: number;
  src: string;
  trans: string;
  /** ok 正常 / echo 模型原样返回 / failed 失败 / cancelled 用户取消 */
  status: "ok" | "echo" | "failed" | "cancelled";
  cont: boolean;
}
