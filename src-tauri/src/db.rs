use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;
use std::path::Path;

/// 内容摘要（备份去重、图片/文件字节比对用）
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

pub struct Db {
    conn: Connection,
    /// kind_counts 缓存：(SQLite total_changes 版本号, 结果)。任何写操作都会让
    /// total_changes 自增，因此无需在每个写方法手动失效。
    kind_counts_cache: std::sync::Mutex<Option<(u64, Vec<(String, i64)>)>>,
}

/// 启动 hash 清扫逻辑版本（审计 B3）：规则变更时 bump，已清扫过的库会重新跑一次。
const REPAIR_HASH_VERSION: &str = "1";
/// kv 中记录「已执行过的清扫版本」；删除该键可强制下次启动重扫。
const REPAIR_HASH_KEY: &str = "repair_hashes_version";

#[allow(dead_code)]
impl Db {
    pub fn open(path: &Path) -> Result<Self, rusqlite::Error> {
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        // 审计 B7（部分）：双开/并发访问时 WAL 写锁竞争不应立刻报 SQLITE_BUSY，
        // 让写操作最多等待 5s 再失败。真正单实例仍需 tauri-plugin-single-instance（见报告建议）。
        conn.pragma_update(None, "busy_timeout", 5_000i64)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS entries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL,
                hash TEXT UNIQUE NOT NULL,
                text TEXT,
                html TEXT,
                image_path TEXT,
                files_json TEXT,
                source TEXT NOT NULL,
                ts INTEGER NOT NULL,
                favorite INTEGER NOT NULL DEFAULT 0,
                size INTEGER NOT NULL DEFAULT 0,
                deleted INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_entries_ts ON entries(ts DESC);
            CREATE INDEX IF NOT EXISTS idx_entries_kind ON entries(kind);
            CREATE INDEX IF NOT EXISTS idx_entries_hash ON entries(hash);
            CREATE TABLE IF NOT EXISTS cards (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                data TEXT NOT NULL,
                name TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_cards_name ON cards(name);
            CREATE TABLE IF NOT EXISTS kv (
                key TEXT PRIMARY KEY,
                value TEXT
            );
            CREATE TABLE IF NOT EXISTS stash (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL,
                text TEXT,
                image_path TEXT,
                files_json TEXT,
                ord REAL NOT NULL DEFAULT 0,
                favorite INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                image_type TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_stash_ord ON stash(ord);",
        )?;
        // 资料夹图片分类列（证件照/身份证/银行卡/驾照等，用于按类型打码）：旧库 ALTER 补。
        {
            let has_it: bool = conn
                .prepare("SELECT name FROM pragma_table_info('stash') WHERE name='image_type'")
                .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, String>(0)))
                .ok()
                .is_some();
            if !has_it {
                let _ = conn.execute_batch("ALTER TABLE stash ADD COLUMN image_type TEXT");
            }
        }
        // 资料夹分组：分组表（用户自建）+ 条目的 group_id（0 = 未分组）
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS stash_group (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                ord REAL NOT NULL DEFAULT 0
            );",
        )?;
        {
            let has_gid: bool = conn
                .prepare("SELECT name FROM pragma_table_info('stash') WHERE name='group_id'")
                .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, String>(0)))
                .ok()
                .is_some();
            if !has_gid {
                let _ = conn.execute_batch("ALTER TABLE stash ADD COLUMN group_id INTEGER NOT NULL DEFAULT 0");
            }
        }
        // 资料夹星标列：新库建表即含，旧库用 ALTER 补。
        {
            let has_fav: bool = conn
                .prepare("SELECT name FROM pragma_table_info('stash') WHERE name='favorite'")
                .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, String>(0)))
                .ok()
                .is_some();
            if !has_fav {
                let _ = conn.execute_batch("ALTER TABLE stash ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0");
            }
        }
        // schema migration: add tags column if missing
        {
            let has_tags: bool = conn
                .prepare("SELECT value FROM kv WHERE key='schema_tags'")
                .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, String>(0)))
                .ok()
                .is_some();
            if !has_tags {
                let _ = conn.execute_batch("ALTER TABLE entries ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
                conn.execute("INSERT OR REPLACE INTO kv(key, value) VALUES('schema_tags', '1')", [])?;
            }
        }
        // schema migration 2026-11-25: 置顶(pinned) 语义改为收藏(favorite)，重命名列并保留数据。
        // 用 kv 标记保证只跑一次；RENAME COLUMN 会保留全部已有 pinned=1 的条目。
        {
            let done: bool = conn
                .prepare("SELECT value FROM kv WHERE key='schema_favorite'")
                .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, String>(0)))
                .ok()
                .is_some();
            if !done {
                let has_pinned: bool = conn
                    .prepare("SELECT name FROM pragma_table_info('entries') WHERE name='pinned'")
                    .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, String>(0)))
                    .ok()
                    .is_some();
                if has_pinned {
                    let _ = conn.execute_batch(
                        "ALTER TABLE entries RENAME COLUMN pinned TO favorite;
                         DROP INDEX IF EXISTS idx_entries_pinned;
                         CREATE INDEX IF NOT EXISTS idx_entries_favorite ON entries(favorite, ts DESC);",
                    );
                }
                conn.execute("INSERT OR REPLACE INTO kv(key, value) VALUES('schema_favorite', '1')", [])?;
            }
        }
        // 此时 favorite 列一定存在（新库建表即含，旧库已 RENAME），统一补建索引。
        // 注意不能放进最前面的建表 batch：旧库那时尚无 favorite 列会导致整个 batch 失败。
        let _ = conn.execute("CREATE INDEX IF NOT EXISTS idx_entries_favorite ON entries(favorite, ts DESC)", []);
        // 剪贴板条目「置顶」列（列表排序用，与 favorite 收藏是两个独立标记）。
        // 必须在上面 schema_favorite 迁移之后：旧库的 pinned 列已被 RENAME 成 favorite，
        // 若提前补列，迁移会把新建的 pinned 再改名一次（与既有 favorite 冲突）。
        {
            let has_pin: bool = conn
                .prepare("SELECT name FROM pragma_table_info('entries') WHERE name='pinned'")
                .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, String>(0)))
                .ok()
                .is_some();
            if !has_pin {
                let _ = conn.execute_batch("ALTER TABLE entries ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
            }
            // 排序索引：pinned DESC, ts DESC, id DESC（与 keyset 分页完全对齐；收藏不参与排序）
            let _ = conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_entries_pin_ts_id
                 ON entries(pinned DESC, ts DESC, id DESC);",
            );
        }
        // 条目级「置顶窗口」状态（编辑器窗口关掉重开还在）：旧库 ALTER 补列。
        {
            let has_on_top: bool = conn
                .prepare("SELECT name FROM pragma_table_info('entries') WHERE name='on_top'")
                .and_then(|mut stmt| stmt.query_row([], |r| r.get::<_, String>(0)))
                .ok()
                .is_some();
            if !has_on_top {
                let _ = conn.execute_batch("ALTER TABLE entries ADD COLUMN on_top INTEGER NOT NULL DEFAULT 0");
            }
        }
        // 收藏筛选用的索引（收藏已不参与排序，只做 favorite_only 过滤）；用 kv 版本标记保证只迁移一次。
        let need_upgrade = conn
            .query_row("SELECT value FROM kv WHERE key='idx_fav_ts_id_v1'", [], |r| r.get::<_, String>(0))
            .optional()
            .ok()
            .flatten()
            .is_none();
        if need_upgrade {
            let _ = conn.execute_batch(
                "DROP INDEX IF EXISTS idx_entries_favorite;
                 CREATE INDEX idx_entries_favorite ON entries(favorite DESC, ts DESC, id DESC);",
            );
            let _ = conn.execute(
                "INSERT OR REPLACE INTO kv(key, value) VALUES('idx_fav_ts_id_v1', '1')",
                [],
            );
        }
        Ok(Self { conn, kind_counts_cache: std::sync::Mutex::new(None) })
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn init_from_legacy(&mut self) -> Result<(), rusqlite::Error> {
        Ok(())
    }

    // ---------------- entries ----------------

    pub fn upsert_entry(
        &self,
        kind: &str,
        hash: &str,
        text: Option<&str>,
        html: Option<&str>,
        image_path: Option<&str>,
        files_json: Option<&str>,
        source: &str,
        ts: i64,
        size: i64,
        tags: &str,
    ) -> Result<Option<i64>, rusqlite::Error> {
        let exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT id FROM entries WHERE hash=?1 AND deleted=0",
                params![hash],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = exists {
            // 去重:已存在则更新时间、来源并刷新分类（避免误判长期残留）
            self.conn
                .execute(
                    "UPDATE entries SET ts=?1, source=?2, kind=?3, tags=?4 WHERE id=?5",
                    params![ts, source, kind, tags, id],
                )?;
            return Ok(None);
        }
        self.conn.execute(
            "INSERT INTO entries (kind, hash, text, html, image_path, files_json, source, ts, size, tags)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            params![kind, hash, text, html, image_path, files_json, source, ts, size, tags],
        )?;
        let id = self.conn.last_insert_rowid();
        Ok(Some(id))
    }

    /// 备份导入专用：新条目 INSERT 且原样保留 ts/favorite/tags/size。
    /// 同 hash 已存在时只补写空 image_path（由调用方判断），其余字段一律不动。
    /// 返回 Some(id) 表示新增，None 表示已存在被跳过。
    pub fn import_entry(
        &self,
        kind: &str,
        hash: &str,
        text: Option<&str>,
        html: Option<&str>,
        image_path: Option<&str>,
        files_json: Option<&str>,
        source: &str,
        ts: i64,
        size: i64,
        tags: &str,
        favorite: bool,
        pinned: bool,
        fill_image_only: bool,
    ) -> Result<Option<i64>, rusqlite::Error> {
        let exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT id FROM entries WHERE hash=?1 AND deleted=0",
                params![hash],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = exists {
            if fill_image_only {
                if let Some(p) = image_path {
                    self.conn.execute(
                        "UPDATE entries SET image_path=?1 WHERE id=?2 AND (image_path IS NULL OR image_path='')",
                        params![p, id],
                    )?;
                }
            }
            return Ok(None);
        }
        self.conn.execute(
            "INSERT INTO entries (kind, hash, text, html, image_path, files_json, source, ts, size, tags, favorite, pinned)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![kind, hash, text, html, image_path, files_json, source, ts, size, tags, favorite as i64, pinned as i64],
        )?;
        Ok(Some(self.conn.last_insert_rowid()))
    }

    /// 按 name 查找卡片 id（备份导入按 name 合并）
    pub fn card_id_by_name(&self, name: &str) -> Result<Option<i64>, rusqlite::Error> {
        self.conn
            .query_row("SELECT id FROM cards WHERE name=?1 ORDER BY id LIMIT 1", params![name], |r| r.get(0))
            .optional()
    }

    /// 仅更新时间戳(用于本应用自己写入剪贴板后被捕获循环读回的去重场景,不改动来源/类型)
    pub fn touch_entry(&self, id: i64, ts: i64) -> Result<(), rusqlite::Error> {
        self.conn
            .execute("UPDATE entries SET ts=?1 WHERE id=?2", params![ts, id])?;
        Ok(())
    }

    pub fn delete_entry(&self, id: i64) -> Result<(), rusqlite::Error> {
        // 物理删除：软删行会在 hash 唯一索引上占坑，导致同内容无法再次入库。
        // 此处直接 DELETE，不再保留 deleted=1 行。
        self.conn
            .execute("DELETE FROM entries WHERE id=?1", params![id])?;
        Ok(())
    }

    pub fn purge_deleted(&self) -> Result<(), rusqlite::Error> {
        self.conn
            .execute("DELETE FROM entries WHERE deleted=1", [])?;
        Ok(())
    }

    // ---------- 资料夹（stash，独立于剪贴板历史） ----------
    pub fn stash_list(
        &self,
    ) -> Result<Vec<(i64, String, Option<String>, Option<String>, Option<String>, i64, f64, i64, Option<String>, i64)>, rusqlite::Error> {
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, text, image_path, files_json, favorite, ord, created_at, image_type, group_id FROM stash ORDER BY ord ASC, created_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, f64>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, Option<String>>(8)?,
                r.get::<_, i64>(9)?,
            ))
        })?;
        rows.collect()
    }

    // ---------- 资料夹分组（用户自建，0 = 未分组） ----------
    pub fn stash_groups(&self) -> Result<Vec<(i64, String, f64)>, rusqlite::Error> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, name, ord FROM stash_group ORDER BY ord ASC, id ASC")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, f64>(2)?)))?;
        rows.collect()
    }

    pub fn stash_group_add(&self, name: &str) -> Result<i64, rusqlite::Error> {
        let ord: f64 = self
            .conn
            .query_row("SELECT COALESCE(MAX(ord), 0) FROM stash_group", [], |r| r.get::<_, f64>(0))
            .unwrap_or(0.0);
        self.conn.execute(
            "INSERT INTO stash_group (name, ord) VALUES (?1, ?2)",
            params![name, ord + 1.0],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    pub fn stash_group_rename(&self, id: i64, name: &str) -> Result<(), rusqlite::Error> {
        self.conn
            .execute("UPDATE stash_group SET name=?2 WHERE id=?1", params![id, name])?;
        Ok(())
    }

    pub fn stash_group_delete(&self, id: i64) -> Result<(), rusqlite::Error> {
        self.conn
            .execute("UPDATE stash SET group_id=0 WHERE group_id=?1", params![id])?;
        self.conn
            .execute("DELETE FROM stash_group WHERE id=?1", params![id])?;
        Ok(())
    }

    pub fn stash_group_assign(&self, ids: &[i64], gid: i64) -> Result<(), rusqlite::Error> {
        for id in ids {
            self.conn
                .execute("UPDATE stash SET group_id=?2 WHERE id=?1", params![id, gid])?;
        }
        Ok(())
    }

    pub fn stash_add(
        &self,
        kind: &str,
        text: Option<&str>,
        image_path: Option<&str>,
        files_json: Option<&str>,
    ) -> Result<i64, rusqlite::Error> {
        let now = chrono::Utc::now().timestamp_millis();
        let ord: f64 = self
            .conn
            .query_row("SELECT COALESCE(MAX(ord), 0) FROM stash", [], |r| r.get::<_, f64>(0))
            .unwrap_or(0.0)
            + 1.0;
        self.conn.execute(
            "INSERT INTO stash (kind, text, image_path, files_json, ord, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![kind, text, image_path, files_json, ord, now],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    pub fn stash_row(
        &self,
        id: i64,
    ) -> Result<Option<(String, Option<String>, Option<String>, Option<String>)>, rusqlite::Error> {
        self.conn
            .query_row(
                "SELECT kind, text, image_path, files_json FROM stash WHERE id=?1",
                params![id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                    ))
                },
            )
            .optional()
    }

    pub fn stash_update_text(&self, id: i64, text: &str) -> Result<(), rusqlite::Error> {
        self.conn
            .execute("UPDATE stash SET text=?2 WHERE id=?1", params![id, text])?;
        Ok(())
    }

    /// 设置图片分类（证件照 / 身份证 / 银行卡 / 驾照 / 其他），用于按类型打码
    pub fn stash_set_image_type(&self, id: i64, image_type: &str) -> Result<(), rusqlite::Error> {
        self.conn.execute(
            "UPDATE stash SET image_type=?2 WHERE id=?1",
            params![id, image_type],
        )?;
        Ok(())
    }

    /// 资料夹条目详情（编辑器复用）：kind / text / image_path / files_json / image_type
    pub fn stash_detail(
        &self,
        id: i64,
    ) -> Result<Option<(String, Option<String>, Option<String>, Option<String>, Option<String>)>, rusqlite::Error> {
        self.conn
            .query_row(
                "SELECT kind, text, image_path, files_json, image_type FROM stash WHERE id=?1",
                params![id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                    ))
                },
            )
            .optional()
    }

    pub fn stash_delete(&self, id: i64) -> Result<(), rusqlite::Error> {
        self.conn
            .execute("DELETE FROM stash WHERE id=?1", params![id])?;
        Ok(())
    }

    pub fn stash_reorder(&self, id: i64, ord: f64) -> Result<(), rusqlite::Error> {
        self.conn
            .execute("UPDATE stash SET ord=?2 WHERE id=?1", params![id, ord])?;
        Ok(())
    }

    pub fn stash_set_favorite(&self, id: i64, fav: bool) -> Result<(), rusqlite::Error> {
        self.conn.execute(
            "UPDATE stash SET favorite=?2 WHERE id=?1",
            params![id, if fav { 1 } else { 0 }],
        )?;
        Ok(())
    }

    /// 批量插入（单事务）：ord 从当前最大值之后连续分配，用于拆分出的多条文本。
    pub fn stash_bulk_add(&self, rows: &[(String, String)]) -> Result<Vec<i64>, rusqlite::Error> {
        let mut out = Vec::with_capacity(rows.len());
        let now = chrono::Utc::now().timestamp_millis();
        let mut ord: f64 = self
            .conn
            .query_row("SELECT COALESCE(MAX(ord), 0) FROM stash", [], |r| r.get::<_, f64>(0))
            .unwrap_or(0.0);
        let tx = self.conn.unchecked_transaction()?;
        for (kind, text) in rows {
            ord += 1.0;
            tx.execute(
                "INSERT INTO stash (kind, text, image_path, files_json, ord, favorite, created_at)
                 VALUES (?1, ?2, NULL, NULL, ?3, 0, ?4)",
                params![kind, text, ord, now],
            )?;
            out.push(tx.last_insert_rowid());
        }
        tx.commit()?;
        Ok(out)
    }

    /// 备份导入用：显式 ord / favorite / created_at，条目按备份顺序接在现有数据之后。
    pub fn stash_add_at(
        &self,
        kind: &str,
        text: Option<&str>,
        image_path: Option<&str>,
        files_json: Option<&str>,
        ord: f64,
        favorite: bool,
        created_at: i64,
    ) -> Result<i64, rusqlite::Error> {
        self.conn.execute(
            "INSERT INTO stash (kind, text, image_path, files_json, ord, favorite, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![kind, text, image_path, files_json, ord, if favorite { 1 } else { 0 }, created_at],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    /// 内容去重：同 kind + 同文本（图片/文件用哈希比较，调用方传入已算好的 digest）
    pub fn stash_find_dup(&self, kind: &str, text: Option<&str>, digest: &str) -> Result<Option<i64>, rusqlite::Error> {
        let mut stmt = self.conn.prepare(
            "SELECT id, text, image_path, files_json FROM stash WHERE kind=?1",
        )?;
        let rows = stmt.query_map(params![kind], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?, r.get::<_, Option<String>>(3)?))
        })?;
        for row in rows {
            let (id, t, img, files) = row?;
            if t.as_deref() == text {
                if digest.is_empty() {
                    return Ok(Some(id));
                }
                let mut h = String::new();
                if let Some(p) = img {
                    if let Ok(b) = std::fs::read(&p) { h.push_str(&sha256_hex(&b)); }
                }
                if let Some(j) = files {
                    for p in serde_json::from_str::<Vec<String>>(&j).unwrap_or_default() {
                        if let Ok(b) = std::fs::read(&p) { h.push_str(&sha256_hex(&b)); }
                    }
                }
                if !h.is_empty() && h == digest {
                    return Ok(Some(id));
                }
            }
        }
        Ok(None)
    }

    pub fn stash_delete_many(&self, ids: &[i64]) -> Result<(), rusqlite::Error> {
        let tx = self.conn.unchecked_transaction()?;
        for id in ids {
            tx.execute("DELETE FROM stash WHERE id=?1", params![id])?;
        }
        tx.commit()
    }

    pub fn stash_touch_all(&self) -> Result<Vec<(i64, String, Option<String>, Option<String>)>, rusqlite::Error> {
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, image_path, files_json FROM stash ORDER BY ord ASC, id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?))
        })?;
        rows.collect()
    }

    /// 清空全部条目（审计 B2）。
    ///
    /// 语义明确：**清空 = 全删**（含置顶），直接物理 `DELETE`，不再只做软删，
    /// 否则 DB 行、全文索引、图片文件都会永久累积。
    /// 返回被清掉的图片路径列表，由调用方负责删除磁盘文件（本层不做 IO 决策）。
    pub fn clear_all(&self) -> Result<Vec<String>, rusqlite::Error> {
        let image_paths: Vec<String> = {
            let mut stmt = self
                .conn
                .prepare("SELECT image_path FROM entries WHERE image_path IS NOT NULL AND image_path <> ''")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            rows.filter_map(Result::ok).collect()
        };
        self.conn.execute("DELETE FROM entries", [])?;
        // 回收已释放的页（WAL 模式下 vacuum 失败不影响功能，忽略错误）
        let _ = self.conn.execute_batch("PRAGMA incremental_vacuum;");
        Ok(image_paths)
    }

    /// 当前所有未删除条目引用的图片路径（启动时孤儿图片 GC 用）。
    pub fn image_paths(&self) -> Result<Vec<String>, rusqlite::Error> {
        let mut stmt = self.conn.prepare(
            "SELECT image_path FROM entries WHERE deleted=0 AND image_path IS NOT NULL AND image_path <> ''",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows.filter_map(Result::ok).collect())
    }

    pub fn set_favorite(&self, id: i64, favorite: bool) -> Result<(), rusqlite::Error> {
        self.conn
            .execute("UPDATE entries SET favorite=?1 WHERE id=?2", params![favorite as i32, id])?;
        Ok(())
    }

    /// 剪贴板条目「置顶」：只影响列表排序（pinned 优先），与收藏互不影响。
    pub fn set_pinned(&self, id: i64, pinned: bool) -> Result<(), rusqlite::Error> {
        self.conn
            .execute("UPDATE entries SET pinned=?1 WHERE id=?2", params![pinned as i32, id])?;
        Ok(())
    }

    /// 条目级「置顶窗口」：编辑器关掉重开时按它恢复 always-on-top。
    pub fn set_on_top(&self, id: i64, on: bool) -> Result<(), rusqlite::Error> {
        self.conn.execute("UPDATE entries SET on_top=?1 WHERE id=?2", params![on as i32, id])?;
        Ok(())
    }

    pub fn on_top(&self, id: i64) -> Result<bool, rusqlite::Error> {
        let v: Option<i64> = self
            .conn
            .query_row("SELECT on_top FROM entries WHERE id=?1", params![id], |r| r.get(0))
            .optional()?;
        Ok(v.unwrap_or(0) != 0)
    }

    pub fn set_ts(&self, id: i64, ts: i64) -> Result<(), rusqlite::Error> {
        self.conn
            .execute("UPDATE entries SET ts=?1 WHERE id=?2", params![ts, id])?;
        Ok(())
    }

    pub fn update_entry_text(&self, id: i64, text: &str, size: i64) -> Result<(), rusqlite::Error> {
        self.conn
            .execute(
                "UPDATE entries SET text=?1, size=?2 WHERE id=?3 AND deleted=0",
                params![text, size, id],
            )?;
        Ok(())
    }

    /// 更新文本与 HTML 源码（编辑器保存用）
    pub fn update_entry_content(
        &self,
        id: i64,
        text: &str,
        html: Option<&str>,
        size: i64,
    ) -> Result<(), rusqlite::Error> {
        self.conn
            .execute(
                "UPDATE entries SET text=?1, html=?2, size=?3 WHERE id=?4 AND deleted=0",
                params![text, html, size, id],
            )?;
        Ok(())
    }

    /// 更新文本、HTML、分类、hash 与标签（编辑器保存用，hash 与内容同步重算）
    pub fn update_entry_content_hash(
        &self,
        id: i64,
        text: &str,
        html: Option<&str>,
        size: i64,
        kind: &str,
        hash: &str,
        tags: &str,
    ) -> Result<(), rusqlite::Error> {
        self.conn
            .execute(
                "UPDATE entries SET text=?1, html=?2, size=?3, kind=?4, hash=?5, tags=?6 WHERE id=?7 AND deleted=0",
                params![text, html, size, kind, hash, tags, id],
            )?;
        Ok(())
    }

    /// 读取条目文本与 HTML 源码（编辑器加载用）
    pub fn get_content(
        &self,
        id: i64,
    ) -> Result<Option<(String, Option<String>)>, rusqlite::Error> {
        use rusqlite::OptionalExtension;
        self.conn
            .query_row(
                "SELECT IFNULL(text,''), html FROM entries WHERE id=?1 AND deleted=0",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
    }

    pub fn set_kind(&self, id: i64, kind: &str) -> Result<(), rusqlite::Error> {
        self.conn
            .execute("UPDATE entries SET kind=?1 WHERE id=?2", params![kind, id])?;
        Ok(())
    }

    pub fn set_tags(&self, id: i64, tags: &str) -> Result<(), rusqlite::Error> {
        self.conn
            .execute("UPDATE entries SET tags=?1 WHERE id=?2", params![tags, id])?;
        Ok(())
    }

    /// 读取条目来源（内嵌编辑器保存时重新分类用）
    pub fn get_source(&self, id: i64) -> Result<Option<String>, rusqlite::Error> {
        use rusqlite::OptionalExtension;
        self.conn
            .query_row("SELECT source FROM entries WHERE id=?1", params![id], |r| {
                r.get(0)
            })
            .optional()
    }

    /// 统计各种类型（归一化：code 与 code:* 合并为一组，text/rich/rtf 合并为「文本」），
    /// 供前端按"当前存在什么类型"自动生成筛选标签。
    /// 固定顺序：text / image / file / url / netdisk / code / token；
    /// 末尾附伪 kind sensitive（token 或打了「敏感信息」标签的条目，与其它 kind 可重叠）。
    /// 前端隐藏 token chip、展示 sensitive；「全部」计数 = 除 sensitive 外之和。
    /// 全库「置顶 / 收藏」条目数（不含软删）。两次 SUM 合在一条 SQL 里，只扫一遍。
    pub fn marker_counts(&self) -> Result<(i64, i64), rusqlite::Error> {
        self.conn.query_row(
            "SELECT COALESCE(SUM(pinned=1),0), COALESCE(SUM(favorite=1),0)
             FROM entries WHERE deleted=0",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
    }

    pub fn kind_counts(&self) -> Result<Vec<(String, i64)>, rusqlite::Error> {
        // 用 SQLite 的 total_changes 作版本号：任何写操作都会自增，读到相同版本直接复用缓存。
        let version = self.conn.total_changes();
        if let Ok(cache) = self.kind_counts_cache.lock() {
            if let Some((v, ref out)) = *cache {
                if v == version { return Ok(out.clone()); }
            }
        }
        let out = self.kind_counts_uncached()?;
        if let Ok(mut cache) = self.kind_counts_cache.lock() {
            *cache = Some((version, out.clone()));
        }
        Ok(out)
    }

    fn kind_counts_uncached(&self) -> Result<Vec<(String, i64)>, rusqlite::Error> {
        // 审计 B4：旧实现每条请求跑 8 个 kind COUNT + 1 个 `tags LIKE '%敏感信息%'` 全表扫，
        // 列表/搜索/翻页每次都重复。这里合并为**一条** `GROUP BY kind, sensitive`，
        // 一次扫描完成全部计数（返回结构与语义保持不变）。
        const ORDER: [&str; 7] = ["text", "image", "file", "url", "netdisk", "code", "token"];
        let mut counts: std::collections::HashMap<&'static str, i64> =
            std::collections::HashMap::new();
        let mut sensitive: i64 = 0;
        {
            let mut stmt = self.conn.prepare(
                "SELECT kind, CASE WHEN tags LIKE '%敏感信息%' THEN 1 ELSE 0 END AS sens, COUNT(*) \
                 FROM entries WHERE deleted=0 GROUP BY kind, sens",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })?;
            for row in rows {
                let (kind, sens, n) = row?;
                // text + rich + rtf 合并为一个「文本」分类（底层 kind 保留，仅展示/筛选合并）；
                // code / code:<lang> 归一化为 code；其它未知 kind 不计入 chips。
                let bucket: Option<&'static str> = if kind == "code" || kind.starts_with("code:") {
                    Some("code")
                } else if kind == "rich" || kind == "rtf" || kind == "text" {
                    Some("text")
                } else {
                    ORDER.iter().copied().find(|k| *k == kind)
                };
                if let Some(bucket) = bucket {
                    *counts.entry(bucket).or_insert(0) += n;
                }
                // 伪 kind sensitive：token 或打了「敏感信息」标签（可与其它 kind 重叠）。
                // 网盘链接完全非敏感：即使旧数据里还残留「敏感信息」标签，也不能计入 sensitive。
                if kind != "netdisk" && (kind == "token" || sens == 1) {
                    sensitive += n;
                }
            }
        }
        let mut out = Vec::new();
        for kind in ORDER {
            if let Some(&n) = counts.get(kind) {
                if n > 0 {
                    out.push((kind.to_string(), n));
                }
            }
        }
        if sensitive > 0 {
            out.push(("sensitive".to_string(), sensitive));
        }
        Ok(out)
    }

    /// 历史记录中存在记录的日期 + 每日数量（本地时区，格式 `YYYY-MM-DD`，升序）。
    ///
    /// 只做一次 GROUP BY 聚合，供前端日期面板“只突出有记录日期并显示数量”。
    /// 日期在 SQLite 侧用 `localtime` 计算，与进程/系统本地时区一致。
    pub fn history_days(&self) -> Result<Vec<(String, i64)>, rusqlite::Error> {
        let mut stmt = self.conn.prepare(
            "SELECT date(ts / 1000, 'unixepoch', 'localtime') AS d, COUNT(*) \
             FROM entries WHERE deleted=0 GROUP BY d ORDER BY d ASC",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        rows.collect()
    }

    /// 网盘重分类候选：现有 url/netdisk 条目（用于把旧数据 link → netdisk 并清理错误敏感标签）。
    ///
    /// 返回 (id, kind, text, html, source, tags_json)，只取有文本的条目。
    pub fn netdisk_reclass_candidates(
        &self,
    ) -> Result<Vec<(i64, String, String, Option<String>, String, String)>, rusqlite::Error> {
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, text, html, source, COALESCE(tags, '[]') \
             FROM entries WHERE deleted=0 AND kind IN ('url', 'netdisk') AND text IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ))
        })?;
        rows.collect()
    }

    /// 遍历有文本的条目，供重新识别类型使用
    pub fn reclassify_source(
        &self,
    ) -> Result<Vec<(i64, String, Option<String>, Option<String>, String)>, rusqlite::Error> {
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, text, html, source FROM entries WHERE deleted=0 AND text IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get::<_, String>(4)?,
            ))
        })?;
        rows.collect()
    }

    pub fn entry(&self, id: i64) -> Result<Option<(String, Option<String>, Option<String>, Option<String>)>, rusqlite::Error> {
        let mut stmt = self.conn.prepare(
            "SELECT kind, text, image_path, files_json FROM entries WHERE id=?1 AND deleted=0 LIMIT 1",
        )?;
        let mut rows = stmt.query_map(params![id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?;
        rows.next().transpose().map_err(Into::into)
    }

    /// 获取单条完整条目（详情窗口用）
    pub fn get_entry_full(&self, id: i64) -> Result<Option<crate::models::ClipboardEntry>, rusqlite::Error> {
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, text, html, image_path, files_json, source, ts, favorite, pinned, size, COALESCE(tags, '[]') FROM entries WHERE id=?1 AND deleted=0 LIMIT 1",
        )?;
        let mut rows = stmt.query_map(params![id], |r| {
            let id: i64 = r.get(0)?;
            let kind: String = r.get(1)?;
            let text: Option<String> = r.get(2)?;
            let html: Option<String> = r.get(3)?;
            let image_path: Option<String> = r.get(4)?;
            let files_json: Option<String> = r.get(5)?;
            let source: String = r.get(6)?;
            let ts: i64 = r.get(7)?;
            let favorite: bool = r.get::<_, i32>(8)? != 0;
            let pinned: bool = r.get::<_, i32>(9)? != 0;
            let size: i64 = r.get(10)?;
            let tags_str: String = r.get(11)?;
            let tags: Vec<String> = serde_json::from_str(&tags_str).unwrap_or_default();
            let snippet = text.as_deref().unwrap_or("").chars().take(200).collect::<String>();
            Ok(crate::models::ClipboardEntry {
                id, kind, text, html, image_path, files: files_json.and_then(|s| serde_json::from_str(&s).ok()), file_names: None, source, ts, favorite, pinned, size, snippet, tags,
            })
        })?;
        rows.next().transpose().map_err(Into::into)
    }

    pub fn total_count(&self) -> Result<i64, rusqlite::Error> {
        self.conn
            .query_row("SELECT COUNT(*) FROM entries WHERE deleted=0", [], |r| r.get(0))
    }

    pub fn apply_retention(&self, max_items: i64, max_days: i64, now: i64) -> Result<i64, rusqlite::Error> {
        let cutoff = now - max_days * 86_400_000;
        self.conn.execute(
            "UPDATE entries SET deleted=1 WHERE deleted=0 AND (ts<?1 OR id IN (
                SELECT id FROM entries WHERE deleted=0 AND favorite=0 AND pinned=0 ORDER BY ts DESC LIMIT -1 OFFSET ?2
            )) AND favorite=0 AND pinned=0",
            params![cutoff, max_items],
        )?;
        let removed = self
            .conn
            .execute("DELETE FROM entries WHERE deleted=1 AND favorite=0 AND pinned=0", [])?;
        Ok(removed as i64)
    }

    pub fn reindex_source(&self) -> Result<Vec<(i64, String, String, Option<String>)>, rusqlite::Error> {
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, IFNULL(text, '') AS t, html FROM entries WHERE deleted=0",
        )?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn recent_ids(&self, limit: i64) -> Result<Vec<i64>, rusqlite::Error> {
        let mut stmt = self
            .conn
            .prepare("SELECT id FROM entries WHERE deleted=0 ORDER BY pinned DESC, ts DESC LIMIT ?1")?;
        let rows = stmt
            .query_map(params![limit], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn ids_by_hash(&self, hash: &str) -> Result<Option<i64>, rusqlite::Error> {
        self.conn
            .query_row(
                "SELECT id FROM entries WHERE hash=?1 AND deleted=0",
                params![hash],
                |r| r.get(0),
            )
            .optional()
    }

    /// 按 hash 查找非删除行（排除指定 id），用于保存时合并重复内容
    pub fn find_id_by_hash_excluding(
        &self,
        hash: &str,
        exclude_id: i64,
    ) -> Result<Option<i64>, rusqlite::Error> {
        self.conn
            .query_row(
                "SELECT id FROM entries WHERE hash=?1 AND deleted=0 AND id<>?2 LIMIT 1",
                params![hash, exclude_id],
                |r| r.get(0),
            )
            .optional()
    }

    /// 启动清扫：逐行按内容重算期望 hash，修正不一致；与既有行内容重复则并入幸存行。
    /// 同时对 rich 行重新分类（旧规则把 Office 单格脚手架误判为 rich）。
    /// 返回 (fixed, merged, reclassified) 数量，幂等。
    ///
    /// 审计 B3：本函数要读全表文本并重算 hash，耗时随条目数线性增长，**不能每次启动都跑**。
    /// 因此用 kv 记录清扫版本：同版本已清扫过则直接跳过；只有版本缺失/不匹配
    /// （首次升级、清扫规则变更、外部改库）时才全表扫描。需要强制重扫时删除 kv 键
    /// `repair_hashes_version` 即可（下次启动会重跑）。
    pub fn repair_hashes(&self) -> (usize, usize, usize) {
        use crate::clipboard::expected_hash;
        if self
            .kv_get(REPAIR_HASH_KEY)
            .ok()
            .flatten()
            .as_deref()
            == Some(REPAIR_HASH_VERSION)
        {
            // 审计 B3：版本一致说明历史数据已清扫过，冷启动不再全表重算 hash。
            return (0, 0, 0);
        }
        let now = chrono::Utc::now().timestamp_millis();
        let rows: Vec<(i64, String, Option<String>, Option<String>, Option<String>)> = {
            let mut stmt = match self
                .conn
                .prepare("SELECT id, kind, text, image_path, html FROM entries WHERE deleted=0")
            {
                Ok(s) => s,
                Err(_) => return (0, 0, 0),
            };
            let res = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
                .and_then(|m| m.collect::<Result<Vec<_>, _>>());
            match res {
                Ok(v) => v,
                Err(_) => return (0, 0, 0),
            }
        };
        let mut fixed = 0usize;
        let mut merged = 0usize;
        let mut reclassified = 0usize;
        for (id, kind, text, image_path, html) in &rows {
            // 逐行记录本行是否发生了 rich→text 降级。
            // 旧实现用全局 `reclassified > 0` 判断，只要前面有一行降级，后面的 rich
            // 行都会被错误地按 text 计算期望 hash。
            let mut current_kind = kind.as_str();
            // ① 重新分类：rich 行如果 html 不含真实排版 → 降级为 text
            if kind == "rich" {
                let should_be_text = html.as_ref().map_or(true, |h| {
                    // 已经不被新规则判为 rich → 降级
                    !crate::clipboard::has_meaningful_formatting(h)
                        || crate::clipboard::is_simple_html(h)
                });
                if should_be_text {
                    let _ = self.conn.execute(
                        "UPDATE entries SET kind='text' WHERE id=?1",
                        params![id],
                    );
                    reclassified += 1;
                    current_kind = "text";
                }
            }

            // ② hash 同步（重新分类后 kind 可能已变）
            let Some(expected) = expected_hash(current_kind, text.as_deref(), image_path.as_deref()) else {
                continue;
            };
            let stored: Option<String> = self
                .conn
                .query_row("SELECT hash FROM entries WHERE id=?1", params![id], |r| r.get(0))
                .optional()
                .unwrap_or(None);
            if stored.as_deref() == Some(expected.as_str()) {
                continue;
            }
            let other = self
                .find_id_by_hash_excluding(&expected, *id)
                .unwrap_or(None);
            if let Some(other_id) = other {
                let _ = self
                    .conn
                    .execute("UPDATE entries SET deleted=1 WHERE id=?1", params![id]);
                let _ = self
                    .conn
                    .execute("UPDATE entries SET ts=?1 WHERE id=?2", params![now, other_id]);
                merged += 1;
            } else {
                let _ = self
                    .conn
                    .execute("UPDATE entries SET hash=?1 WHERE id=?2", params![&expected, id]);
                fixed += 1;
            }
        }
        // 全部完成才写标记：中途失败/崩溃时下次启动会重新清扫，不会漏修。
        let _ = self.kv_set(REPAIR_HASH_KEY, REPAIR_HASH_VERSION);
        (fixed, merged, reclassified)
    }

    /// 一次性把旧 `source`（窗口标题/会话标题）迁移为应用显示名。
    /// 只改展示来源，不动标签；识别不了的保留原值。
    pub fn migrate_source_labels(&self) -> usize {
        const KEY: &str = "source_app_migrated_v2";
        if self.kv_get(KEY).ok().flatten().as_deref() == Some("1") {
            return 0;
        }
        let rows: Vec<(i64, String)> = {
            let mut stmt = match self
                .conn
                .prepare("SELECT id, source FROM entries WHERE deleted=0")
            {
                Ok(s) => s,
                Err(_) => return 0,
            };
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .and_then(|m| m.collect::<Result<Vec<_>, _>>())
                .unwrap_or_default()
        };
        let mut changed = 0usize;
        for (id, source) in rows {
            let next = crate::clipboard::normalize_source_label(&source);
            if next != source {
                let _ = self
                    .conn
                    .execute("UPDATE entries SET source=?1 WHERE id=?2", params![next, id]);
                changed += 1;
            }
        }
        let _ = self.kv_set(KEY, "1");
        changed
    }

    /// 一次性恢复历史示例卡片（仅开发构建；正式安装包不包含示例/测试数据）。
    /// 只在 cards 为空且未执行过时插入；之后用户删除也不会自动重现。
    #[cfg(debug_assertions)]
    pub fn seed_demo_cards(&self) -> usize {
        const KEY: &str = "demo_cards_seeded_v1";
        if self.kv_get(KEY).ok().flatten().as_deref() == Some("1") {
            return 0;
        }
        let count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM cards", [], |r| r.get(0))
            .unwrap_or(0);
        if count > 0 {
            let _ = self.kv_set(KEY, "1");
            return 0;
        }
        let cards: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("demo_cards.json")).unwrap_or_default();
        let now = chrono::Utc::now().timestamp_millis();
        let mut inserted = 0usize;
        for card in cards {
            let name = card
                .get("company")
                .and_then(|c| c.get("name"))
                .and_then(|n| n.as_str())
                .unwrap_or("示例卡片")
                .to_string();
            let data = card.to_string();
            if self.upsert_card(None, &data, &name, now).is_ok() {
                inserted += 1;
            }
        }
        let _ = self.kv_set(KEY, "1");
        inserted
    }

    // ---------------- cards ----------------

    pub fn list_cards(&self) -> Result<Vec<(i64, String, String, i64)>, rusqlite::Error> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, data, name, updated_at FROM cards ORDER BY updated_at DESC")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_card(&self, id: i64) -> Result<Option<(i64, Value, String, i64)>, rusqlite::Error> {
        let mut stmt = self.conn.prepare("SELECT id, data, name, updated_at FROM cards WHERE id=?1")?;
        let mut rows = stmt.query_map(params![id], |r| {
            let data: String = r.get(1)?;
            Ok((r.get(0)?, serde_json::from_str::<Value>(&data).unwrap_or(Value::Null), r.get(2)?, r.get(3)?))
        })?;
        rows.next().transpose().map_err(Into::into)
    }

    pub fn upsert_card(&self, id: Option<i64>, data: &str, name: &str, now: i64) -> Result<i64, rusqlite::Error> {
        if let Some(id) = id {
            self.conn.execute(
                "UPDATE cards SET data=?1, name=?2, updated_at=?3 WHERE id=?4",
                params![data, name, now, id],
            )?;
            Ok(id)
        } else {
            self.conn.execute(
                "INSERT INTO cards (data, name, updated_at) VALUES (?1,?2,?3)",
                params![data, name, now],
            )?;
            Ok(self.conn.last_insert_rowid())
        }
    }

    pub fn delete_card(&self, id: i64) -> Result<(), rusqlite::Error> {
        self.conn.execute("DELETE FROM cards WHERE id=?1", params![id])?;
        Ok(())
    }

    // ---------------- kv ----------------

    pub fn kv_get(&self, key: &str) -> Result<Option<String>, rusqlite::Error> {
        self.conn
            .query_row("SELECT value FROM kv WHERE key=?1", params![key], |r| r.get(0))
            .optional()
    }

    pub fn kv_set(&self, key: &str, value: &str) -> Result<(), rusqlite::Error> {
        self.conn.execute(
            "INSERT OR REPLACE INTO kv (key, value) VALUES (?1,?2)",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn kv_del(&self, key: &str) -> Result<(), rusqlite::Error> {
        self.conn.execute("DELETE FROM kv WHERE key=?1", params![key])?;
        Ok(())
    }

    /// 数据目录迁移：把 image_path 前缀为 from_prefix 的行指向 to_dir 下同名文件，
    /// 文件同步搬移（存在才搬）。返回处理行数。
    pub fn relocate_images(
        &self,
        from_prefix: &str,
        to_dir: &std::path::Path,
    ) -> Result<usize, rusqlite::Error> {
        let _ = std::fs::create_dir_all(to_dir);
        let rows: Vec<(i64, String)> = {
            let mut stmt = self.conn.prepare(
                "SELECT id, image_path FROM entries \
                 WHERE image_path IS NOT NULL AND substr(image_path, 1, length(?1)) = ?1",
            )?;
            let map = stmt.query_map(params![from_prefix], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
            map.filter_map(|r| r.ok()).collect()
        };
        let mut n = 0;
        for (id, old) in rows {
            let fname = std::path::Path::new(&old)
                .file_name()
                .map(|s| s.to_os_string());
            let Some(fname) = fname else { continue };
            let new_path = to_dir.join(fname);
            if std::path::Path::new(&old).exists() && !new_path.exists() {
                if std::fs::rename(&old, &new_path).is_err() {
                    let _ = std::fs::copy(&old, &new_path);
                }
            }
            let new_str = new_path.to_string_lossy().into_owned();
            self.conn.execute(
                "UPDATE entries SET image_path=?1 WHERE id=?2",
                params![new_str, id],
            )?;
            n += 1;
        }
        Ok(n)
    }

    /// 获取所有去重标签（按出现频率降序）
    pub fn get_all_tags(&self) -> Result<Vec<(String, i64)>, rusqlite::Error> {
        let mut stmt = self.conn.prepare(
            "SELECT tags FROM entries WHERE deleted=0 AND tags != '[]'"
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut counts: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
        for row in rows {
            let json = row?;
            if let Ok(arr) = serde_json::from_str::<Vec<String>>(&json) {
                for tag in arr {
                    *counts.entry(tag).or_insert(0) += 1;
                }
            }
        }
        let mut sorted: Vec<(String, i64)> = counts.into_iter().collect();
        sorted.sort_by(|a, b| b.1.cmp(&a.1));
        Ok(sorted)
    }

    /// 获取条目的标签
    pub fn get_tags(&self, id: i64) -> Result<Vec<String>, rusqlite::Error> {
        let json: String = self.conn.query_row(
            "SELECT tags FROM entries WHERE id=?1 AND deleted=0",
            params![id],
            |r| r.get(0),
        )?;
        Ok(serde_json::from_str(&json).unwrap_or_default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_db(name: &str) -> Db {
        let dir = std::env::temp_dir().join(format!("icdbtest_{}_{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Db::open(&dir.join("test.db")).unwrap()
    }

    /// 回归：旧库的 pinned 列会被迁移成 favorite（2026-11-25 语义变更），
    /// 新增的 pinned（置顶）列必须在这段迁移之后才补，否则会被改名掉、导致查询报 no such column。
    #[test]
    fn migration_adds_pinned_after_pinned_to_favorite_rename() {
        let dir = std::env::temp_dir().join(format!("icdbtest_migpin_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("old.db");
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE entries (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    kind TEXT NOT NULL, hash TEXT UNIQUE NOT NULL, text TEXT, html TEXT,
                    image_path TEXT, files_json TEXT, source TEXT NOT NULL, ts INTEGER NOT NULL,
                    pinned INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0,
                    deleted INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
                INSERT INTO entries (kind, hash, text, source, ts, pinned)
                VALUES ('text', 'old-1', '旧置顶条目', 's', 100, 1);",
            )
            .unwrap();
        }
        let db = Db::open(&path).unwrap();
        let e = db.get_entry_full(1).unwrap().unwrap();
        assert!(e.favorite, "旧 pinned=1 应保留为收藏");
        assert!(!e.pinned, "新置顶列默认未置顶");
        db.set_pinned(1, true).unwrap();
        assert!(db.get_entry_full(1).unwrap().unwrap().pinned);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn upsert_dedup_by_hash() {
        let db = tmp_db("dedup");
        let ts = 1_700_000_000_000i64;
        let first = db
            .upsert_entry("text", "abc-hash", Some("hello"), None, None, None, "测试", ts, 5, "[]")
            .unwrap();
        assert_eq!(first, Some(1));
        let second = db
            .upsert_entry("text", "abc-hash", Some("hello"), None, None, None, "测试", ts + 1, 5, "[]")
            .unwrap();
        assert_eq!(second, None, "相同 hash 应去重返回 None");
        assert_eq!(db.total_count().unwrap(), 1);
    }

    #[test]
    fn soft_delete_and_pin() {
        let db = tmp_db("pin");
        let ts = 1_700_000_000_000i64;
        let id = db
            .upsert_entry("text", "h1", Some("a"), None, None, None, "s", ts, 1, "[]")
            .unwrap()
            .unwrap();
        db.set_favorite(id, true).unwrap();
        assert_eq!(db.total_count().unwrap(), 1);
        db.delete_entry(id).unwrap();
        assert_eq!(db.total_count().unwrap(), 0);
        db.purge_deleted().unwrap();
        assert_eq!(db.ids_by_hash("h1").unwrap(), None);
    }

    #[test]
    fn clear_all_physically_deletes_rows_and_returns_images() {
        // 审计 B2：清空 = 全删（含置顶），并返回需要回收的图片路径
        let db = tmp_db("clear_all");
        let ts = 1_700_000_000_000i64;
        let id1 = db
            .upsert_entry("text", "c1", Some("a"), None, None, None, "s", ts, 1, "[]")
            .unwrap()
            .unwrap();
        db.delete_entry(id1).unwrap(); // 已软删的行也必须被物理清掉
        let id2 = db
            .upsert_entry(
                "image",
                "c2",
                None,
                None,
                Some(r"C:\data\images\ic_clip_abc.png"),
                None,
                "s",
                ts + 1,
                10,
                "[]",
            )
            .unwrap()
            .unwrap();
        db.set_favorite(id2, true).unwrap();

        let images = db.clear_all().unwrap();
        assert_eq!(
            images,
            vec![r"C:\data\images\ic_clip_abc.png".to_string()],
            "应返回被清空条目引用的图片路径"
        );
        assert_eq!(db.total_count().unwrap(), 0, "清空后不应有可见条目");
        // 物理删除：连 deleted=1 的行也不应存在
        let rows: i64 = db
            .conn
            .query_row("SELECT COUNT(*) FROM entries", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 0, "clear_all 必须物理 DELETE 所有行（含置顶/已软删）");
        // 幂等
        assert!(db.clear_all().unwrap().is_empty());
    }

    #[test]
    fn kind_counts_single_group_by_matches_legacy_semantics() {
        // 审计 B4 回归：一次 GROUP BY 必须与旧的 9 条 COUNT 语义完全一致
        // （code/code:* 合并、sensitive 伪 kind 可与其它 kind 重叠、软删不计、固定顺序）
        let db = tmp_db("kind_counts");
        let ts = 1_700_000_000_000i64;
        let add = |kind: &str, hash: &str, tags: &str| {
            db.upsert_entry(kind, hash, Some("x"), None, None, None, "s", ts, 1, tags)
                .unwrap()
                .unwrap()
        };
        add("text", "kc-1", "[]");
        add("code:rust", "kc-2", "[]");
        add("code", "kc-3", "[]");
        add("token", "kc-4", "[]");
        add("image", "kc-5", "[]");
        add("text", "kc-6", r#"["敏感信息"]"#);
        let deleted = add("text", "kc-7", r#"["敏感信息"]"#);
        db.delete_entry(deleted).unwrap();

        assert_eq!(
            db.kind_counts().unwrap(),
            vec![
                ("text".to_string(), 2),      // kc-1 + kc-6（kc-7 软删不计）
                ("image".to_string(), 1),     // kc-5
                ("code".to_string(), 2),      // code:rust + code 归一化合并
                ("token".to_string(), 1),     // kc-4
                ("sensitive".to_string(), 2), // token + 打标签的 text（可重叠）
            ],
            "GROUP BY 合并后的计数/顺序必须与旧实现一致"
        );
        // 空库/全删后返回空
        let empty = tmp_db("kind_counts_empty");
        assert!(empty.kind_counts().unwrap().is_empty());
    }

    #[test]
    fn history_days_groups_by_local_date_and_ignores_deleted() {
        let db = tmp_db("history_days");
        let now = chrono::Local::now();
        let ts = now.timestamp_millis();
        let add = |hash: &str, ts: i64| {
            db.upsert_entry("text", hash, Some("x"), None, None, None, "s", ts, 1, "[]")
                .unwrap()
                .unwrap()
        };
        add("hd-1", ts);
        add("hd-2", ts + 1);
        let deleted = add("hd-3", ts + 2);
        db.delete_entry(deleted).unwrap();

        let days = db.history_days().unwrap();
        let expected_day = now.format("%Y-%m-%d").to_string();
        assert_eq!(days, vec![(expected_day, 2)], "按本地日期聚合、软删不计");
        assert!(tmp_db("history_days_empty").history_days().unwrap().is_empty());
    }

    #[test]
    fn netdisk_reclass_candidates_only_urls_with_text() {
        let db = tmp_db("netdisk_candidates");
        let ts = 1_700_000_000_000i64;
        let id_url = db
            .upsert_entry("url", "nd-1", Some("https://pan.baidu.com/s/x?pwd=1"), None, None, None, "s", ts, 1, "[]")
            .unwrap()
            .unwrap();
        let id_netdisk = db
            .upsert_entry("netdisk", "nd-2", Some("https://pan.quark.cn/s/y"), None, None, None, "s", ts, 1, "[]")
            .unwrap()
            .unwrap();
        // 非 url/netdisk 不在候选内
        db.upsert_entry("text", "nd-3", Some("https://pan.baidu.com/s/z"), None, None, None, "s", ts, 1, "[]")
            .unwrap();
        let rows = db.netdisk_reclass_candidates().unwrap();
        let ids: Vec<i64> = rows.iter().map(|r| r.0).collect();
        assert!(ids.contains(&id_url));
        assert!(ids.contains(&id_netdisk));
        assert_eq!(ids.len(), 2);
    }

    #[test]
    fn marker_counts_ignore_deleted_and_stay_independent() {
        // 筛选栏那两颗 chip 靠这个计数决定出现与否：软删不算、两个标记互不影响
        let db = tmp_db("marker_counts");
        let ts = 1_700_000_000_000i64;
        let add = |hash: &str| {
            db.upsert_entry("text", hash, Some("x"), None, None, None, "s", ts, 1, "[]")
                .unwrap()
                .unwrap()
        };
        let a = add("mc-1");
        let b = add("mc-2");
        let c = add("mc-3");
        assert_eq!(db.marker_counts().unwrap(), (0, 0));

        db.set_pinned(a, true).unwrap();
        assert_eq!(db.marker_counts().unwrap(), (1, 0));
        db.set_favorite(a, true).unwrap();
        // 同一条既置顶又收藏：两个计数各算一次，互不吞并
        assert_eq!(db.marker_counts().unwrap(), (1, 1));

        db.set_pinned(b, true).unwrap();
        db.set_favorite(c, true).unwrap();
        assert_eq!(db.marker_counts().unwrap(), (2, 2));

        // 取消置顶只减置顶数
        db.set_pinned(b, false).unwrap();
        assert_eq!(db.marker_counts().unwrap(), (1, 2));

        // 软删的条目不再计入
        db.delete_entry(c).unwrap();
        assert_eq!(db.marker_counts().unwrap(), (1, 1));
    }

    #[test]
    fn kind_counts_merges_text_rich_rtf() {
        let db = tmp_db("kind_counts_text_merge");
        let ts = 1_700_000_000_000i64;
        let add = |kind: &str, hash: &str| {
            db.upsert_entry(kind, hash, Some("x"), None, None, None, "s", ts, 1, "[]")
                .unwrap()
                .unwrap()
        };
        add("text", "tm-1");
        add("rich", "tm-2");
        add("rtf", "tm-3");
        add("image", "tm-4");

        let counts = db.kind_counts().unwrap();
        assert_eq!(
            counts,
            vec![("text".to_string(), 3), ("image".to_string(), 1)],
            "text/rich/rtf 必须合并成一个 text 计数，且不再出现 rich/rtf chip"
        );
    }

    #[test]
    fn kind_counts_sensitive_excludes_netdisk_even_with_stale_tag() {
        let db = tmp_db("kind_counts_netdisk_sensitive");
        let ts = 1_700_000_000_000i64;
        let add = |kind: &str, hash: &str, tags: &str| {
            db.upsert_entry(kind, hash, Some("x"), None, None, None, "s", ts, 1, tags)
                .unwrap()
                .unwrap()
        };
        add("netdisk", "nd-1", r#"["网盘链接","敏感信息·密码"]"#);
        add("netdisk", "nd-2", r#"["网盘链接"]"#);
        add("token", "tk-1", "[]");
        add("text", "tx-1", r#"["敏感信息·银行卡"]"#);

        let map: std::collections::HashMap<String, i64> =
            db.kind_counts().unwrap().into_iter().collect();
        // sensitive 只统计 token + 非网盘的敏感 text；旧网盘残留标签不能计入
        assert_eq!(map.get("sensitive"), Some(&2));
        assert_eq!(map.get("netdisk"), Some(&2));
    }

    #[test]
    fn open_sets_wal_and_busy_timeout() {
        // 审计 B7（部分）：并发写 SQLite 时等待而不是立刻 SQLITE_BUSY
        let db = tmp_db("busy_timeout");
        let busy: i64 = db
            .conn()
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .unwrap();
        assert_eq!(busy, 5_000);
        let mode: String = db
            .conn()
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
    }

    #[test]
    fn repair_hashes_skips_after_version_marker_and_can_be_forced() {
        // 审计 B3：冷启动不再每次全表重算 hash；同版本已清扫过则跳过
        let db = tmp_db("repair_gate");
        assert_eq!(db.repair_hashes(), (0, 0, 0));
        assert_eq!(
            db.kv_get(REPAIR_HASH_KEY).unwrap().as_deref(),
            Some(REPAIR_HASH_VERSION),
            "清扫完成后必须写入版本标记"
        );
        // 标记存在时即使有陈旧 hash 也跳过（避免每次启动线性扫描）
        let id = db
            .upsert_entry(
                "text",
                &crate::clipboard::hash_text("BROKEN"),
                Some("alpha"),
                None,
                None,
                None,
                "s",
                1,
                5,
                "[]",
            )
            .unwrap()
            .unwrap();
        assert_eq!(db.repair_hashes(), (0, 0, 0));
        assert_eq!(
            db.ids_by_hash(&crate::clipboard::hash_text("alpha")).unwrap(),
            None,
            "版本标记命中时应跳过全表清扫"
        );
        // 删除标记 = 强制下次启动重扫
        db.kv_del(REPAIR_HASH_KEY).unwrap();
        assert_eq!(db.repair_hashes().0, 1);
        assert_eq!(
            db.ids_by_hash(&crate::clipboard::hash_text("alpha")).unwrap(),
            Some(id)
        );
    }

    #[test]
    fn retention_keeps_favorite() {
        let db = tmp_db("ret");
        let now = 1_700_000_000_000i64;
        for i in 0..50 {
            let favorite = i == 49;
            let id = db
                .upsert_entry(
                    "text",
                    &format!("ret-{}", i),
                    Some("x"),
                    None,
                    None,
                    None,
                    "s",
                    now - i * 1000,
                    1,
                    "[]",
                )
                .unwrap()
                .unwrap();
            if favorite {
                db.set_favorite(id, true).unwrap();
            }
        }
        // 保留 20 条 + 过期 1 天以上的
        db.apply_retention(20, 1, now).unwrap();
        let total = db.total_count().unwrap();
        assert!(total >= 2, "置顶项必须保留,favorite=1 且 ts 最新");
        let recent = db.recent_ids(100).unwrap();
        assert!(recent.contains(&db.ids_by_hash("ret-49").unwrap().unwrap()));
    }

    #[test]
    fn legacy_edit_duplicate_detection() {
        // 模拟历史版本 bug：编辑器保存只改 text 不重算 hash → 内容相同却产生两条
        let db = tmp_db("legacy_dup");
        let ts = 1_700_000_000_000i64;
        let h1 = crate::clipboard::hash_text("T1");
        let h2 = crate::clipboard::hash_text("T2");
        let id_x = db
            .upsert_entry("text", &h1, Some("T1"), None, None, None, "打印进程", ts, 2, "[]")
            .unwrap()
            .unwrap();
        db.update_entry_content(id_x, "T2", None, 2).unwrap();
        let id_y = db
            .upsert_entry("text", &h2, Some("T2"), None, None, None, "InfoCard", ts + 1, 2, "[]")
            .unwrap()
            .unwrap();
        assert_ne!(id_x, id_y, "旧逻辑会插入内容完全相同的重复行");
        // 修复后保存路径应能发现该冲突(排除自身)
        assert_eq!(
            db.find_id_by_hash_excluding(&h2, id_x).unwrap(),
            Some(id_y),
            "编辑后的新 hash 与既有行冲突,应能被检出"
        );
        // 排除正确 id 时无冲突(不会把自己当重复)
        assert_eq!(db.find_id_by_hash_excluding(&h2, id_y).unwrap(), None);
    }

    #[test]
    fn repair_hashes_fixes_stale_and_merges_dupes() {
        let db = tmp_db("repair_hash");
        let ts = 1_700_000_000_000i64;
        // id1: 文本 alpha，hash 陈旧(与内容不符) → 修正
        let id1 = db
            .upsert_entry(
                "text",
                &crate::clipboard::hash_text("BROKEN1"),
                Some("alpha"),
                None,
                None,
                None,
                "s",
                ts,
                5,
                "[]",
            )
            .unwrap()
            .unwrap();
        // id2: 文本 beta，hash 正确 → 保持
        let id2 = db
            .upsert_entry(
                "text",
                &crate::clipboard::hash_text("beta"),
                Some("beta"),
                None,
                None,
                None,
                "s",
                ts + 1,
                4,
                "[]",
            )
            .unwrap()
            .unwrap();
        // id3: 与 id2 内容相同但 hash 陈旧 → 并入 id2
        let _id3 = db
            .upsert_entry(
                "text",
                &crate::clipboard::hash_text("BROKEN2"),
                Some("beta"),
                None,
                None,
                None,
                "s",
                ts + 2,
                4,
                "[]",
            )
            .unwrap()
            .unwrap();

        let (fixed, merged, reclassified) = db.repair_hashes();
        assert_eq!(fixed, 1, "id1 的 hash 应被修正");
        assert_eq!(merged, 1, "id3 应并入 id2");
        assert_eq!(reclassified, 0, "无 rich→text 降级");
        assert_eq!(
            db.ids_by_hash(&crate::clipboard::hash_text("alpha")).unwrap(),
            Some(id1)
        );
        assert_eq!(
            db.ids_by_hash(&crate::clipboard::hash_text("beta")).unwrap(),
            Some(id2),
            "重复内容只保留一条(幸存 id2)"
        );
        assert_eq!(db.total_count().unwrap(), 2);
        // 幂等:再次清扫无变化（删掉版本标记，真正跑一遍而不是被门闩跳过）
        db.kv_del(REPAIR_HASH_KEY).unwrap();
        let (f2, m2, r2) = db.repair_hashes();
        assert_eq!((f2, m2, r2), (0, 0, 0));
    }

    #[test]
    fn repair_hashes_reclassifies_rich_to_text() {
        let db = tmp_db("repair_reclassify");
        let ts = 1_700_000_000_000i64;

        // 插入 rich 行，html 是 Excel 单格脚手架（has_meaningful_formatting=false）
        let excel_html = "<html><body><table><tr><td>20150821-20170118</td></tr></table></body></html>";
        let text_val = "20150821-20170118";
        let id = db
            .upsert_entry(
                "rich",
                &crate::clipboard::hash_text(text_val),
                Some(text_val),
                Some(excel_html),
                None,
                None,
                "乌镇.xlsx - WPS Office",
                ts,
                3,
                "[]",
            )
            .unwrap()
            .unwrap();

        // 确认 kind=rich
        let k: String = db.conn
            .query_row("SELECT kind FROM entries WHERE id=?1", params![id], |r| r.get(0))
            .unwrap();
        assert_eq!(k, "rich");

        // 执行 repair_hashes → 降级为 text
        let (fixed, merged, reclassified) = db.repair_hashes();
        assert_eq!(reclassified, 1, "应将 Excel 单格 rich 降级为 text");
        assert_eq!(fixed, 0);
        assert_eq!(merged, 0);

        let k2: String = db.conn
            .query_row("SELECT kind FROM entries WHERE id=?1", params![id], |r| r.get(0))
            .unwrap();
        assert_eq!(k2, "text");

        // 幂等（删除版本标记后强制重扫，验证逻辑本身幂等而不是被门闩跳过）
        db.kv_del(REPAIR_HASH_KEY).unwrap();
        let (f2, m2, r2) = db.repair_hashes();
        assert_eq!((f2, m2, r2), (0, 0, 0));
    }
}

