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
}