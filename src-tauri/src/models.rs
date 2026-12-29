use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
#[allow(dead_code)]
pub enum EntryKind {
    Text,
    Rich,
    Rtf,
    Image,
    File,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClipboardEntry {
    pub id: i64,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_names: Option<Vec<String>>,
    pub source: String,
    pub ts: i64,
    pub favorite: bool,
    /// 剪贴板列表「置顶」：只影响排序，与 favorite（收藏）互不影响。
    #[serde(default)]
    pub pinned: bool,
    pub size: i64,
    pub snippet: String,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateEntry {
    pub kind: String,
    pub text: Option<String>,
    pub html: Option<String>,
    pub image_path: Option<String>,
    pub files: Option<Vec<String>>,
    pub source: String,
}

#[derive(Debug, Serialize)]
pub struct SearchResult {
    pub entries: Vec<ClipboardEntry>,
    pub total: i64,
    pub page: i64,
    pub page_size: i64,
    pub elapsed_ms: u64,
    pub kinds: Vec<(String, i64)>,
    /// 全库「已置顶 / 已收藏」的条目数（不受筛选条件影响）。筛选栏据此决定
    /// 那两颗标记 chip 要不要出现：一个置顶都没有时就不该摆一个「置顶」筛选。
    pub pinned_count: i64,
    pub favorite_count: i64,
    /// 仅 `get_entries(include_days=true)` 返回：历史记录中存在的日期（本地时区
    /// `YYYY-MM-DD`）+ 当日数量，供剪贴板日期筛选面板使用；普通翻页请求不返回。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub days: Option<Vec<(String, i64)>>,
}

// ---------------- 信息卡片 ----------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompanyCard {
    pub id: Option<i64>,
    pub company: CompanyInfo,
    pub legal_person: Option<LegalPersonInfo>,
    pub shareholders: Vec<Shareholder>,
    pub finance: Option<FinanceInfo>,
    pub history: Vec<ChangeRecord>,
    pub relations: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CompanyInfo {
    pub name: String,
    pub credit_code: String,
    pub credit_code_short: String,
    pub legal_person: String,
    pub address: String,
    pub registered_capital: String,
    pub establish_date: String,
    pub status: String,
    pub scope: String,
    pub registration_authority: String,
    pub company_type: String,
    pub approval_date: String,
    pub industry: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct LegalPersonInfo {
    pub name: String,
    pub id_card: String,
    pub position: String,
    pub phone: String,
    pub address: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Shareholder {
    pub name: String,
    pub ratio: String,
    pub amount: String,
    pub method: String,
    #[serde(rename = "type")]
    pub invest_type: String,
    pub date: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FinanceInfo {
    pub registered_capital: String,
    pub paid_capital: String,
    pub annual_report: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ChangeRecord {
    pub date: String,
    #[serde(rename = "item")]
    pub item: String,
    pub before: String,
    pub after: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CardList {
    pub cards: Vec<CompanyCard>,
    pub total: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub struct BackupPayload {
    #[serde(default)]
    pub r#type: String,
    #[serde(default)]
    pub version: i64,
    #[serde(default)]
    pub exported_at: String,
    /// v1-v3 的条目数组（v4 不使用，但保留兼容）
    #[serde(default)]
    pub data: Option<serde_json::Value>,
    /// 仅记录用户导出时勾选了什么；导入逻辑只以字段是否存在为准，不读此字段
    #[serde(default)]
    pub options: Option<serde_json::Value>,
    #[serde(default)]
    pub entries: Option<Vec<serde_json::Value>>,
    #[serde(default)]
    pub cards: Option<Vec<serde_json::Value>>,
    #[serde(default)]
    pub watermarks: Option<Vec<serde_json::Value>>,
    #[serde(default)]
    pub watermark_settings: Option<serde_json::Value>,
    #[serde(default)]
    pub background: Option<serde_json::Value>,
    /// V3：全量背景图库 + 当前选中 id
    #[serde(default)]
    pub backgrounds: Option<Vec<serde_json::Value>>,
    #[serde(default)]
    pub background_selected: Option<String>,
    /// V5：资料夹（条目 + 状态：顺序/星标/排版）
    #[serde(default)]
    pub stash: Option<serde_json::Value>,
    #[serde(default)]
    pub stash_state: Option<serde_json::Value>,
}

/// 备份面板统计：每类数量/体积 + 按 kind 细分（V3）
#[derive(Debug, Serialize, Deserialize, Default)]
pub struct SubStat {
    pub key: String,
    pub label: String,
    pub count: i64,
    pub bytes: i64,
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct CategoryStat {
    pub count: i64,
    pub bytes: i64,
    #[serde(default)]
    pub parts: Vec<SubStat>,
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct BackupStats {
    pub entries: CategoryStat,
    pub cards: CategoryStat,
    pub watermarks: CategoryStat,
    pub background: CategoryStat,
    #[serde(default)]
    pub stash: CategoryStat,
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct ImportFailure {
    pub index: i64,
    pub name: String,
    pub reason: String,
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct ImportResult {
    pub added: i64,
    #[serde(default)]
    pub updated: i64,
    pub skipped: i64,
    #[serde(default)]
    pub cards_added: i64,
    #[serde(default)]
    pub cards_updated: i64,
    #[serde(default)]
    pub failed: i64,
    #[serde(default)]
    pub failures: Vec<ImportFailure>,
    /// v5：资料夹
    #[serde(default)]
    pub stash_added: i64,
    #[serde(default)]
    pub stash_skipped: i64,
    #[serde(default)]
    pub stash_failed: i64,
}