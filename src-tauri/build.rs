use std::fs;

fn main() {
    // Model/runtime directories are not tracked in git. Create them on demand so
    // Tauri's resource walker does not fail on a fresh clone without models.
    for dir in ["resources/vlm", "resources/textai"] {
        let _ = fs::create_dir_all(dir);
    }
    tauri_build::build()
}
