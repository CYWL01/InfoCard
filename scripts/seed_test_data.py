"""写入 InfoCard 全类型 + 数学公式测试数据（v7，在历史数据全清后执行）。

覆盖 EntryKind 全部类型：text/rich/rtf/image/file/url/netdisk/email/phone/code/code:*/token。
公式：12 个数学公式（含用户截图求根公式），用 data-type=inline-math/block-math + data-latex 节点，
      独立公式条目 + 富文本内嵌两种组织；求根公式条目置顶。
"""
import base64
import pathlib
import sqlite3
import time

ROOT = pathlib.Path("C:/InfoCard/data")
(ROOT / "db").mkdir(parents=True, exist_ok=True)
(ROOT / "images").mkdir(parents=True, exist_ok=True)
DB = ROOT / "db" / "infocard.db"
conn = sqlite3.connect(DB)
conn.executescript(
    """
    CREATE TABLE IF NOT EXISTS entries (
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
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
    INSERT OR REPLACE INTO kv(key,value) VALUES('schema_tags','1'),('schema_favorite','1');
    """
)
cols = {r[1] for r in conn.execute("PRAGMA table_info(entries)")}
if "tags" not in cols:
    conn.execute("ALTER TABLE entries ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'")

# 清空全部条目（幂等：重复执行不叠加；清掉任何来源的历史数据）
conn.execute("DELETE FROM entries")

NOW = int(time.time() * 1000)

# ---------- 测试图片（png + webp 各一张） ----------
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=="
)
IMG_PNG = ROOT / "images" / "ic_test_sample.png"
IMG_PNG.write_bytes(PNG)
# 最小合法 webp（RIFF/WEBP VP8L 1x1）
WEBP = base64.b64decode("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")
IMG_WEBP = ROOT / "images" / "ic_test_sample.webp"
IMG_WEBP.write_bytes(WEBP)


def _esc(latex):
    return (latex.replace("&", "&amp;").replace("<", "&lt;")
            .replace(">", "&gt;").replace('"', "&quot;"))


def inline(latex):
    """行内公式节点（KaTeX/Tiptap mathematics 约定）。"""
    e = _esc(latex)
    return f'<span data-type="inline-math" data-latex="{e}" class="inline-math">{e}</span>'


def block(latex):
    """独立公式节点。"""
    e = _esc(latex)
    return f'<div data-type="block-math" data-latex="{e}" class="block-math">{e}</div>'


# ---------- 12 个数学公式 ----------
FORMULAS = [
    ("F01-求根公式(截图)", r"x = \frac{-(-4) \pm \sqrt{28}}{2 \times 3}", "分式+根号+±"),
    ("F02-基础分式", r"\frac{a}{b}", "m:f"),
    ("F03-上下标", r"x^{2} + y_{1}", "m:sSup/m:sSub"),
    ("F04-上下标嵌套", r"x_{i}^{2}", "m:sSubSup"),
    ("F05-根式", r"\sqrt{28}", "m:rad"),
    ("F06-求和", r"\sum_{i=1}^{n} i", "m:nary"),
    ("F07-积分", r"\int_{0}^{1} x^{2}\,dx", "m:nary"),
    ("F08-括号分式", r"\left(\frac{a}{b}\right)", "m:d"),
    ("F09-2x2矩阵", r"\begin{matrix}a & b \\ c & d\end{matrix}", "m:m"),
    ("F10-3x3矩阵", r"\begin{bmatrix}1&2&3\\4&5&6\\7&8&9\end{bmatrix}", "m:m+方括号"),
    ("F11-分段函数", r"f(x)=\begin{cases}x,&x\ge0\\-x,&x<0\end{cases}", "m:eqArr+m:d"),
    ("F12-align多行", r"\begin{aligned}a&=b+1\\c&=d+2\end{aligned}", "多行等号对齐(OMML)"),
]

rows = []  # (kind, hash, text, html, image_path, files_json, fav, tags)

# ===== 1. 独立公式条目（每条一个 block 公式，标题标明名称） =====
for i, (name, latex, note) in enumerate(FORMULAS):
    html = (
        f"<h2>{name}</h2>"
        f"<p>类型：{note}</p>"
        + block(latex)
        + f"<p>公式源码：<code>{_esc(latex)}</code></p>"
    )
    fav = 1 if i == 0 else 0  # 截图求根公式置顶
    rows.append(("rich", f"test-v7-formula-{i+1:02d}", f"{name}｜{latex}", html, None, None, fav, '["数学公式","测试"]'))

# ===== 2. 富文本内嵌公式（混排：行内 + 独立 + 表格 + 代码块） =====
rich_html = (
    "<h1>测试：富文本全面样式 + 内嵌数学公式</h1>"
    '<p style="text-align:center">居中段落：二次方程求根 '
    + inline(r"x = \frac{-(-4) \pm \sqrt{28}}{2 \times 3}") + "</p>"
    "<p>行内公式：" + inline(r"E = mc^2") + "，求和 " + inline(r"\sum_{i=1}^{n} i") + "。</p>"
    "<h2>表格（合并/对齐/行高列宽）</h2>"
    '<table><tr style="height:40px"><th colwidth="180" style="text-align:center">项目</th>'
    '<th colwidth="220" style="text-align:center">公式</th></tr>'
    '<tr style="height:36px"><td colwidth="180" style="text-align:center">分式</td>'
    '<td colwidth="220" style="text-align:center">' + inline(r"\frac{a}{b}") + "</td></tr>"
    '<tr><td colspan="2" style="text-align:center">合并单元格 · ' + inline(r"\sqrt{28}") + "</td></tr></table>"
    "<h2>独立公式</h2>" + block(r"\int_{0}^{1} x^{2}\,dx") +
    "<h2>代码块</h2><pre><code>const answer = 42;\nconsole.log(answer);</code></pre>"
    "<p><a href='https://example.com'>超链接</a>，<strong>加粗</strong>、<em>斜体</em>、<u>下划线</u>、<s>删除线</s>。</p>"
)
rows.append(("rich", "test-v7-rich-all", "富文本全样式｜内嵌公式、表格、代码块", rich_html, None, None, 1, '["富文本","测试"]'))

# ===== 3. 其余类型全覆盖 =====
plain = [
    ("text", "test-v7-text", "InfoCard 测试数据：纯文本卡片，验证基础显示与复制。", 0, "[]"),
    ("rtf", "test-v7-rtf", "RTF 来源富文本测试条目（按 text 通道归并）。", 0, "[]"),
    ("url", "test-v7-url", "https://example.com/docs?sum=1", 0, "[]"),
    ("netdisk", "test-v7-netdisk", "https://pan.quark.cn/s/abcdefg 提取码: test", 0, '["网盘链接"]'),
    ("email", "test-v7-email", "test.user@example.com", 0, "[]"),
    ("phone", "test-v7-phone", "138-0013-8000", 0, "[]"),
    ("code", "test-v7-code", "SELECT * FROM entries WHERE kind='rich';", 0, "[]"),
    ("code:javascript", "test-v7-code-js", "const answer = 42;\nfunction add(a, b) { return a + b; }\nconsole.log(add(1, 2));", 0, "[]"),
    ("code:python", "test-v7-code-py", "def fib(n):\n    a, b = 0, 1\n    for _ in range(n):\n        a, b = b, a + b\n    return a", 0, "[]"),
    ("token", "test-v7-token", "sk-test-abcdefghijklmnopqrstuvwxyz123456", 0, '["敏感信息"]'),
]
for kind, h, text, fav, tags in plain:
    rows.append((kind, h, text, None, None, None, fav, tags))

# 图片类型（png + webp）
rows.append(("image", "test-v7-image-png", "测试图片条目（PNG）", None, str(IMG_PNG), None, 0, "[]"))
rows.append(("image", "test-v7-image-webp", "测试图片条目（WebP）", None, str(IMG_WEBP), None, 0, "[]"))

# 文件类型（files_json + 文件名）
files_json = '["C:\\\\InfoCard\\\\data\\\\images\\\\ic_test_sample.png"]'
rows.append(("file", "test-v7-file", "测试文件条目：ic_test_sample.png", None, None, files_json, 0, "[]"))

# ---------- 写库 ----------
for i, (kind, h, text, html, image, files, fav, tags) in enumerate(rows):
    conn.execute(
        """INSERT INTO entries
           (kind,hash,text,html,image_path,files_json,source,ts,favorite,size,deleted,tags)
           VALUES(?,?,?,?,?,?,?,?,?,?,0,?)""",
        (kind, h, text, html, image, files, "test-seed-v7", NOW - i * 1000, fav, len(text or ""), tags),
    )
conn.commit()

kinds = conn.execute("SELECT kind, COUNT(*) FROM entries WHERE deleted=0 GROUP BY kind ORDER BY kind").fetchall()
total = conn.execute("SELECT COUNT(*) FROM entries WHERE deleted=0").fetchone()[0]
print(f"DB={DB} TOTAL={total}")
print("KINDS:", ", ".join(f"{k}={n}" for k, n in kinds))
conn.close()
