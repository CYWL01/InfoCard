/**
 * 使用说明书同步：官网仓库的 infocard-guide.html 是唯一来源，
 * 项目这份 = 官网正文 + 两处「随包补丁」，全部在这里生成，不要再手改。
 *
 *   npm run guide:pull    从官网版生成/更新 infocard-guide.html
 *   npm run guide:check   只比对，漂移就退出码 1（挂在 npm run check 里）
 *
 * 源文件默认取同级的 CYWL01.github.io 仓库，可用环境变量覆盖：
 *   GUIDE_SRC=D:\path\to\infocard-guide.html
 *
 * 随包补丁只有这两条，改这里等于同时改所有安装包：
 *   1. 站内页面链接收回页内锚点 —— 安装目录里只有这一个 HTML，指向 infocard.html / index.html 都是死链
 *   2. 补回「打开即定位快捷键」脚本 —— 程序「设置 → 关于 → 使用说明」用 #keys 打开，JS 失效时也能落位
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = join(ROOT, 'infocard-guide.html');
const DEFAULT_SOURCE = join(ROOT, '..', 'CYWL01.github.io', 'infocard-guide.html');

/** 官网版里指向站内其它页面的链接 */
const SITE_PAGES = ['infocard.html', 'index.html'];

/** 随包补丁 2 的正文（保持 LF，写出时统一转 CRLF） */
const ANCHOR_SCRIPT = `<!-- 打开即定位：无 hash 直接进入时，模拟点击「快捷键」锚点，自动滑到该栏目 -->
<script>(function(){
try{if('scrollRestoration' in history){history.scrollRestoration='manual'}}catch(e){}
function go(){
  if(location.hash)return;
  var a=document.querySelector('.nav-links a[href="#keys"]')||document.querySelector('a[href="#keys"]');
  if(a){a.click();return}
  location.hash='keys';
}
if(document.readyState==='loading'){
  document.addEventListener('DOMContentLoaded',go);
}else{go()}
})();</script>
`;

const toLf = (s) => s.replace(/\r\n/g, '\n');
const toCrlf = (s) => toLf(s).replace(/\n/g, '\r\n');

/** 官网版 → 随包版：加两处补丁，换行统一成 LF（仓库 .gitattributes 是 eol=lf） */
function build(sourceHtml) {
  let html = toLf(sourceHtml);

  // 补丁 1：站内页面 → 页内锚点
  for (const page of SITE_PAGES) {
    html = html.split(`href="${page}"`).join('href="#top"');
  }

  // 补丁 2：定位到快捷键
  if (!html.includes('history.scrollRestoration')) {
    if (!html.includes('</body>')) throw new Error('源文件里找不到 </body>，说明书结构可能变了');
    html = html.replace('</body>', `${ANCHOR_SCRIPT}</body>`);
  }

  return html;
}

function sourcePath() {
  const override = process.argv[3] || process.env.GUIDE_SRC;
  return override ? resolve(override) : DEFAULT_SOURCE;
}

function readSource(file) {
  if (!existsSync(file)) return null;
  return readFileSync(file, 'utf8');
}

/** 第一处差异的行号与上下文，便于定位 */
function firstDiff(a, b) {
  const la = a.split('\n');
  const lb = b.split('\n');
  for (let i = 0; i < Math.max(la.length, lb.length); i++) {
    if (la[i] !== lb[i]) {
      const trim = (s) => (s === undefined ? '（缺失）' : s.length > 110 ? `${s.slice(0, 110)}…` : s);
      return `第 ${i + 1} 行\n  官网版: ${trim(la[i])}\n  项目版: ${trim(lb[i])}`;
    }
  }
  return '';
}

function pull() {
  const file = sourcePath();
  const source = readSource(file);
  if (!source) {
    console.error(`[guide] 找不到官网说明书：${file}`);
    console.error('[guide] 把官网仓库放在同级目录，或用 GUIDE_SRC 指定文件路径');
    process.exit(1);
  }
  const next = build(source);
  const prev = existsSync(TARGET) ? readFileSync(TARGET, 'utf8') : null;
  if (prev === next) {
    console.log(`[guide] 已是最新：${TARGET.replace(`${ROOT}\\`, '')}（${next.length} 字符）`);
    return;
  }
  writeFileSync(TARGET, next, 'utf8');
  const delta = !prev ? `新增 ${next.length} 字符` : `${prev.length} → ${next.length} 字符`;
  console.log(`[guide] 已从官网版生成：infocard-guide.html（${delta}）`);
}

function check() {
  const file = sourcePath();
  const source = readSource(file);
  if (!source) {
    console.log(`[guide] 跳过：找不到官网说明书（${file}），如需校验请设置 GUIDE_SRC`);
    return;
  }
  if (!existsSync(TARGET)) {
    console.error('[guide] 项目里没有 infocard-guide.html，先跑 npm run guide:pull');
    process.exit(1);
  }
  const expected = build(source);
  const actual = readFileSync(TARGET, 'utf8');
  if (expected === actual) {
    console.log('[guide] 一致：随包说明书与官网版同步');
    return;
  }
  console.error('[guide] 不一致：随包说明书相对官网版已漂移');
  const where = firstDiff(expected, actual);
  if (where) console.error(`[guide] ${where}`);
  console.error('[guide] 处理办法：编辑官网仓库那一份，然后 npm run guide:pull');
  process.exit(1);
}

const cmd = process.argv[2];
if (cmd === 'pull') pull();
else if (cmd === 'check') check();
else {
  console.error('用法：node scripts/guide.mjs <pull|check> [源文件路径]');
  process.exit(1);
}
