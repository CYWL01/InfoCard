//! 在数据根写一份「说明.txt + 说明.html」。
//!
//! 用户在资源管理器里点进 `data\` 会看到十几个子目录，不知道哪个能删、哪个删了会丢东西。
//! 这里用同一份清单渲染两种格式：
//! - `说明.txt`  —— 记事本双击即开，分块列表，不依赖等宽字体对齐；
//! - `说明.html` —— 浏览器双击即开，表格 + 颜色，排版更清楚。
//!
//! 两个文件都是**程序生成物**：每次启动按当前版本重写（内容没变就跳过），写好后设只读，
//! 防止误改误删。用户手改的内容会在下次启动时被覆盖，文件开头也写明了这一点。

use std::fs;
use std::path::Path;

pub const TXT_NAME: &str = "说明.txt";
pub const HTML_NAME: &str = "说明.html";

/// 写进文件头的版本号，改清单时一起改，方便用户判断说明是否对应当前版本。
const DOC_VERSION: &str = "2.1.0";

#[derive(Clone, Copy, PartialEq)]
enum Level {
    /// 别删：删了丢数据（历史 / 图片 / 图库 / 设置）
    Keep,
    /// 删了不坏，但要重新下载或重建
    Cost,
    /// 随便删，程序会自动重建
    Free,
}

impl Level {
    fn tag(self) -> &'static str {
        match self {
            Level::Keep => "[别删]",
            Level::Cost => "[要重来]",
            Level::Free => "[可删]",
        }
    }
    fn color(self) -> &'static str {
        match self {
            Level::Keep => "#c0392b",
            Level::Cost => "#b8860b",
            Level::Free => "#1e8449",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Level::Keep => "别删",
            Level::Cost => "删了要重来",
            Level::Free => "可删",
        }
    }
}

struct Item {
    name: &'static str,
    what: &'static str,
    level: Level,
    why: &'static str,
}

const ITEMS: &[Item] = &[
    Item {
        name: "db\\",
        what: "SQLite 主库：剪贴板历史、卡片、资料夹条目都在这里",
        level: Level::Keep,
        why: "删了所有历史记录和卡片都会消失",
    },
    Item {
        name: "index\\",
        what: "全文搜索索引（中文分词后建的倒排索引）",
        level: Level::Keep,
        why: "删了搜索会失效；程序会重建，但重建前搜不到旧内容",
    },
    Item {
        name: "images\\",
        what: "剪贴板里复制过的图片原图；images\\watermarks\\ 是自定义水印",
        level: Level::Keep,
        why: "删了对应记录的图片就打不开了",
    },
    Item {
        name: "clips\\",
        what: "剪贴板条目附带的文件副本",
        level: Level::Keep,
        why: "删了对应条目里的附件会丢失",
    },
    Item {
        name: "editor\\",
        what: "编辑器里的草稿与自动保存内容",
        level: Level::Keep,
        why: "删了未导出的草稿会丢失",
    },
    Item {
        name: "stash\\",
        what: "资料夹（收藏夹）里的附件副本",
        level: Level::Keep,
        why: "删了资料夹里的文件会打不开",
    },
    Item {
        name: "wallpapers\\",
        what: "背景图库：gallery\\ 是「我的图片」实际目录，gallery-index.json 是索引",
        level: Level::Keep,
        why: "删了「设置 → 外观 → 我的图片」里自己加的背景就没了",
    },
    Item {
        name: "brand-icons\\",
        what: "给桌面/开始菜单快捷方式换图标用的 .ico 与更新脚本",
        level: Level::Free,
        why: "删了下次启动或改图标时会重新生成",
    },
    Item {
        name: "cache\\",
        what: "临时缓存：cache\\ocr\\ 识别结果、cache\\shot\\ 截图中间文件",
        level: Level::Free,
        why: "删了不影响数据，下次用到再生成",
    },
    Item {
        name: "logs\\",
        what: "运行日志",
        level: Level::Free,
        why: "删了不影响使用，程序会重新写",
    },
    Item {
        name: "models\\",
        what: "「设置 → 模型」下载的模型文件（models\\textai\\*.gguf）",
        level: Level::Cost,
        why: "删了软件本身没事，但下载过的模型要重新下载（几个 GB）",
    },
    Item {
        name: "pin\\",
        what: "贴图窗口的临时图片",
        level: Level::Free,
        why: "关掉贴图后就没用了，删了不影响",
    },
    Item {
        name: "local\\",
        what: "界面引擎（WebView2）的浏览器缓存：Cache、Local Storage 等，通常几百个小文件",
        level: Level::Free,
        why: "占了整个目录体积的绝大部分，删了下次启动会重建（首次略慢）",
    },
    Item {
        name: "settings.json",
        what: "全部设置项（快捷键、外观、截图参数等）",
        level: Level::Keep,
        why: "删了所有设置回到默认值",
    },
    Item {
        name: "glossary.txt",
        what: "翻译用的术语表（自定义译名）",
        level: Level::Keep,
        why: "删了自己维护的术语会丢失",
    },
    Item {
        name: "custom-root.txt",
        what: "只在设置里改过数据目录时才有：记录自定义数据目录的绝对路径",
        level: Level::Keep,
        why: "别手改，改了等于把数据位置指到别处",
    },
    Item {
        name: ".migrated / .gallery-seeded / .gallery-migrated",
        what: "一次性标记：数据迁移完成、内置示例壁纸已播种、旧图库已迁移",
        level: Level::Keep,
        why: "删了会触发重复迁移，内置壁纸也可能重新出现",
    },
];

fn render_txt(root: &Path) -> String {
    let mut s = String::new();
    s.push_str("InfoCard 数据目录说明\n");
    s.push_str(&format!(
        "版本 v{DOC_VERSION}　位置 {}\n",
        root.to_string_lossy()
    ));
    s.push_str("（本文件由程序自动生成，每次启动会按当前版本重写；手改的内容会丢，别在这里记笔记）\n");
    s.push_str("============================================================\n\n");
    s.push_str("这个目录放的是 InfoCard 的全部数据：剪贴板历史、图片、背景图库、设置、日志。\n");
    s.push_str("备份或换电脑时，把整个目录复制走就行；但不要单独删里面的子目录。\n\n");
    s.push_str("标记含义：\n");
    s.push_str("  [别删]   删了会丢东西（历史记录 / 图片 / 图库 / 设置）\n");
    s.push_str("  [要重来] 删了软件不会坏，但要重新下载或重建\n");
    s.push_str("  [可删]   随便删，程序会自动重建\n\n");
    for it in ITEMS {
        s.push_str("------------------------------------------------------------\n");
        s.push_str(&format!("{}  {}\n", it.name, it.level.tag()));
        s.push_str(&format!("  是什么：{}\n", it.what));
        s.push_str(&format!("  怎么办：{}\n", it.why));
    }
    s.push_str("------------------------------------------------------------\n\n");
    s.push_str("其他提示：\n");
    s.push_str("  · 想清理又怕删错：关掉软件后只删 cache\\、logs\\、local\\ 这三个就行。\n");
    s.push_str("  · 「设置」里有清理缓存/清理日志的入口，不用手动删。\n");
    s.push_str("  · 换电脑搬数据：整个目录复制过去即可，路径变了在「设置 → 通用 → 数据目录」里改。\n");
    s.push_str("  · 卸载软件会连同这个目录一起删除（彻底卸载，不留残留），需要保留请先备份。\n");
    s
}

fn render_html(root: &Path) -> String {
    let mut rows = String::new();
    for it in ITEMS {
        rows.push_str(&format!(
            "<tr><td class=\"n\">{}</td><td>{}</td><td class=\"v\" style=\"color:{}\">{}</td><td class=\"w\">{}</td></tr>\n",
            html_escape(it.name),
            html_escape(it.what),
            it.level.color(),
            it.level.label(),
            html_escape(it.why)
        ));
    }
    let path = html_escape(&root.to_string_lossy());
    format!(
        r#"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>InfoCard 数据目录说明</title>
<style>
  :root {{ color-scheme: light; }}
  * {{ box-sizing: border-box; }}
  body {{ margin: 0; padding: 32px 28px 56px; background: #f6f7f9;
         font: 14px/1.7 "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif; color: #22252a; }}
  .wrap {{ max-width: 1080px; margin: 0 auto; }}
  h1 {{ font-size: 21px; margin: 0 0 6px; letter-spacing: .3px; }}
  .sub {{ color: #6b7280; font-size: 12.5px; margin-bottom: 18px; }}
  .sub code {{ background: #eceef2; padding: 1px 6px; border-radius: 4px; font-family: Consolas, monospace; }}
  .lead {{ background: #fff; border: 1px solid #e3e6ec; border-radius: 10px; padding: 14px 16px; margin-bottom: 14px; }}
  .lead p {{ margin: 0 0 8px; }}
  .lead p:last-child {{ margin-bottom: 0; }}
  .legend {{ display: flex; gap: 18px; flex-wrap: wrap; font-size: 12.5px; color: #4b5563; margin: 12px 0 18px; }}
  .legend b {{ font-weight: 600; }}
  table {{ width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e3e6ec;
           border-radius: 10px; overflow: hidden; }}
  th, td {{ text-align: left; padding: 10px 12px; border-bottom: 1px solid #eef0f4; vertical-align: top; }}
  th {{ background: #f1f3f7; font-size: 12.5px; color: #4b5563; font-weight: 600; white-space: nowrap; }}
  tr:last-child td {{ border-bottom: 0; }}
  td.n {{ font-family: Consolas, "Microsoft YaHei UI", monospace; font-size: 12.5px; white-space: nowrap;
          color: #111827; font-weight: 600; }}
  td.v {{ white-space: nowrap; font-weight: 600; font-size: 12.5px; }}
  td.w {{ color: #55595f; font-size: 12.5px; }}
  .tips {{ background: #fff; border: 1px solid #e3e6ec; border-radius: 10px; padding: 14px 16px; margin-top: 16px; }}
  .tips h2 {{ font-size: 14px; margin: 0 0 8px; }}
  .tips ul {{ margin: 0; padding-left: 20px; color: #444a52; }}
  .tips li {{ margin: 3px 0; }}
</style>
</head>
<body>
<div class="wrap">
  <h1>InfoCard 数据目录说明</h1>
  <div class="sub">版本 v{v}　位置 <code>{path}</code>　·　本文件由程序自动生成，每次启动按当前版本重写，手改会丢</div>

  <div class="lead">
    <p>这个目录放的是 InfoCard 的全部数据：<b>剪贴板历史、图片、背景图库、设置、日志</b>。备份或换电脑时把整个目录复制走就行，<b>不要单独删里面的子目录</b>。</p>
    <p>看起来目录很多，是因为程序按功能各开一个分区，首次启动就一次性建好；其中 <code>local\</code> 是界面引擎的浏览器缓存，通常占体积的绝大部分，也是最没用的。</p>
  </div>

  <div class="legend">
    <span><b style="color:#c0392b">别删</b>　删了会丢东西</span>
    <span><b style="color:#b8860b">删了要重来</b>　不坏，但要重新下载或重建</span>
    <span><b style="color:#1e8449">可删</b>　自动重建</span>
  </div>

  <table>
    <thead><tr><th>目录 / 文件</th><th>是什么</th><th>能不能删</th><th>说明</th></tr></thead>
    <tbody>
{rows}    </tbody>
  </table>

  <div class="tips">
    <h2>其他提示</h2>
    <ul>
      <li>想清理又怕删错：关掉软件后只删 <b>cache\、logs\、local\</b> 这三个就行。</li>
      <li>「设置」里有清理缓存 / 清理日志的入口，不用手动删。</li>
      <li>换电脑搬数据：整个目录复制过去即可，路径变了在「设置 → 通用 → 数据目录」里改。</li>
      <li>卸载软件会连同这个目录一起删除（彻底卸载、不留残留），需要保留请先备份。</li>
    </ul>
  </div>
</div>
</body>
</html>
"#,
        v = DOC_VERSION,
        path = path,
        rows = rows
    )
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn set_readonly(p: &Path, ro: bool) {
    if let Ok(md) = fs::metadata(p) {
        let mut perm = md.permissions();
        if perm.readonly() != ro {
            perm.set_readonly(ro);
            let _ = fs::set_permissions(p, perm);
        }
    }
}

/// 内容一致就不动文件（省掉每次启动的写盘与时间戳变化），否则重写并恢复只读。
fn write_if_changed(path: &Path, content: &str) {
    if let Ok(old) = fs::read_to_string(path) {
        if old == content {
            set_readonly(path, true);
            return;
        }
    }
    // 只读文件不能直接覆盖，先解除再写
    set_readonly(path, false);
    if let Err(e) = fs::write(path, content) {
        eprintln!("[data-readme] 写入 {:?} 失败: {e}", path);
        return;
    }
    set_readonly(path, true);
}

/// 在数据根生成 / 刷新说明文件。失败只记录，不影响启动。
pub fn ensure(dir: &Path) {
    let txt = render_txt(dir);
    let html = render_html(dir);
    write_if_changed(&dir.join(TXT_NAME), &txt);
    write_if_changed(&dir.join(HTML_NAME), &html);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!(
            "ic-readme-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn writes_both_files_and_sets_readonly() {
        let d = tmp("base");
        ensure(&d);
        let txt = d.join(TXT_NAME);
        let html = d.join(HTML_NAME);
        assert!(txt.is_file() && html.is_file(), "两个说明文件都要生成");

        let t = fs::read_to_string(&txt).unwrap();
        assert!(t.contains("InfoCard 数据目录说明"));
        for it in ITEMS {
            assert!(t.contains(it.name), "txt 缺少条目 {}", it.name);
        }
        assert!(fs::metadata(&txt).unwrap().permissions().readonly());

        let h = fs::read_to_string(&html).unwrap();
        assert!(h.starts_with("<!DOCTYPE html>"));
        assert!(h.contains("<table>"));
        assert!(h.contains("local\\"));

        // 清理：只读文件在 Windows 上删不掉，先解除
        set_readonly(&txt, false);
        set_readonly(&html, false);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn rewrite_restores_readonly_and_skips_identical() {
        let d = tmp("rewrite");
        ensure(&d);
        let txt = d.join(TXT_NAME);

        // 用户手改 + 去掉只读
        set_readonly(&txt, false);
        fs::write(&txt, "我改过").unwrap();
        ensure(&d);
        let t = fs::read_to_string(&txt).unwrap();
        assert!(t.contains("InfoCard 数据目录说明"), "手改内容应被覆盖");
        assert!(fs::metadata(&txt).unwrap().permissions().readonly(), "重写后应恢复只读");

        // 再跑一次：内容一致，不应报错
        ensure(&d);
        assert!(fs::read_to_string(&txt).unwrap().contains("数据目录说明"));

        set_readonly(&txt, false);
        set_readonly(&d.join(HTML_NAME), false);
        let _ = fs::remove_dir_all(&d);
    }
}