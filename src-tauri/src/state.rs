use std::sync::{Arc, atomic::{AtomicBool, AtomicIsize}};
use crate::db::Db;
use crate::search::SearchIndex;

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<std::sync::Mutex<Db>>,
    pub search: Arc<SearchIndex>,
    pub target_hwnd: Arc<AtomicIsize>,
    pub running: Arc<AtomicBool>,
    pub app_handle: Arc<std::sync::Mutex<Option<tauri::AppHandle>>>,
    pub clip_restore_pos: Arc<std::sync::Mutex<Option<(i32, i32)>>>,
    /// 前端当前可见列表的条目 id（顺序 = 屏幕上的顺序，含筛选）。
    /// Alt+1~Alt+0 用它定位「第 N 条」，保证与用户看到的一致。
    pub paste_order: Arc<std::sync::Mutex<Vec<i64>>>,
}