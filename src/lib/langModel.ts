import * as tf from "@tensorflow/tfjs-core";
import { io } from "@tensorflow/tfjs-core";
import { loadGraphModel, type GraphModel } from "@tensorflow/tfjs-converter";
import "@tensorflow/tfjs-backend-cpu";
import type { ClipboardEntry, EntryKind } from "../types";
import { isCodeKind, codeLang } from "../types";
import { api } from "./api";
import { useClipboardStore } from "../store/clipboard";

const BASE = `${import.meta.env.BASE_URL}vscode-model/`;
const MODEL_JSON = `${BASE}model.json`;
const WEIGHTS = `${BASE}group1-shard1of1.bin`;

const MIN_CONTENT = 20;
const MAX_CONTENT = 100_000;
const MIN_CONF = 0.2;
const SHORT_LENGTH = 300;
const RELAX_CONF = 0.1;

// 与 VS Code languageDetectionWebWorker.ts 一致的置信度修正
const CONF_POS1 = new Set(["js", "html", "json", "ts", "css", "py", "xml", "php"]);
const CONF_POS2 = new Set(["cpp", "sh", "java", "cs", "c"]);
const CONF_NEG = new Set(["bat", "ini", "makefile", "sql", "csv", "toml"]);

// 模型短 id -> InfoCard 规范语言名（与后端 detect_language 同一命名空间，也与 highlight.js 兼容）
const MODEL_TO_LANG: Record<string, string> = {
  js: "javascript",
  ts: "typescript",
  py: "python",
  rs: "rust",
  cpp: "cpp",
  c: "c",
  cs: "csharp",
  go: "go",
  java: "java",
  php: "php",
  sh: "bash",
  html: "html",
  css: "css",
  xml: "xml",
  json: "json",
  sql: "sql",
  rb: "ruby",
  pl: "perl",
  hs: "haskell",
  erl: "erlang",
  lua: "lua",
  r: "r",
  matlab: "matlab",
  swift: "swift",
  scala: "scala",
  kotlin: "kotlin",
  dart: "dart",
  ps1: "powershell",
  bat: "batch",
  ini: "ini",
  makefile: "makefile",
  csv: "csv",
  toml: "toml",
  md: "markdown",
  yaml: "yaml",
  tex: "tex",
  coffee: "coffeescript",
  mm: "objective-c",
};

function adjust(id: string, conf: number): number {
  if (CONF_POS1.has(id)) conf += 0.05;
  else if (CONF_POS2.has(id)) conf += 0.025;
  else if (CONF_NEG.has(id)) conf -= 0.5;
  return conf;
}

let modelPromise: Promise<GraphModel | null> | null = null;
const cache = new Map<string, string | null>();
/** 缓存上限：key 含文本片段，条目多了白占内存；按插入顺序淘汰最旧的 */
const CACHE_LIMIT = 512;
/** 空闲这么久后释放 tfjs 模型（权重 + CPU 后端里的张量）；下次检测按需重载 */
const IDLE_UNLOAD_MS = 120_000;
let activeDetects = 0;
let lastUseAt = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleIdleUnload() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (activeDetects > 0 || Date.now() - lastUseAt < IDLE_UNLOAD_MS - 1000) return;
    const p = modelPromise;
    modelPromise = null;
    cache.clear();
    void p
      ?.then((m) => {
        // GraphModel 继承 tfjs-core 的 dispose，释放模型权重
        (m as unknown as { dispose?: () => void } | null)?.dispose?.();
      })
      .catch(() => {});
  }, IDLE_UNLOAD_MS);
}

async function fetchModel() {
  const [jsonRes, binRes] = await Promise.all([fetch(MODEL_JSON), fetch(WEIGHTS)]);
  if (!jsonRes.ok || !binRes.ok) {
    throw new Error(`语言模型加载失败(${jsonRes.status}/${binRes.status})`);
  }
  const modelJson = await jsonRes.json();
  const weightsBuffer = await binRes.arrayBuffer();
  return { modelJson, weightsBuffer };
}

async function getModel(): Promise<GraphModel | null> {
  if (modelPromise) return modelPromise;
  modelPromise = (async () => {
    tf.env().set("IS_NODE", false);
    tf.env().set("PROD", true);
    if (!(await tf.setBackend("cpu"))) {
      throw new Error("无法启用 CPU 后端");
    }
    const { modelJson, weightsBuffer } = await fetchModel();
    const typed = modelJson as {
      modelTopology: unknown;
      signature?: Record<string, unknown>;
      weightsManifest?: Array<{ weights: io.WeightsManifestEntry[] }>;
    };
    const weightSpecs = typed.weightsManifest?.[0]?.weights ?? [];
    const handler = io.fromMemory({
      modelTopology: typed.modelTopology,
      weightSpecs,
      weightData: weightsBuffer,
      signature: typed.signature,
    });
    return await loadGraphModel(handler, { strict: true });
  })().catch((e) => {
    console.warn("[langModel] 初始化失败，本次会话不再尝试", e);
    return null;
  });
  return modelPromise;
}

/**
 * 用 VS Code 同款 guesslang 模型检测语言，返回规范名（如 "javascript"），不达标返回 null。
 * 结果按文本缓存。
 */
export async function detectLang(raw: string): Promise<string | null> {
  let text = raw.length >= MAX_CONTENT ? raw.slice(0, MAX_CONTENT) : raw;
  text = text.replace(/\r\n/g, "\n");
  const key = `${text.length}:${text.slice(0, 200)}`;
  if (cache.has(key)) return cache.get(key) ?? null;

  lastUseAt = Date.now();
  activeDetects += 1;
  try {
    const model = await getModel();
    if (!model) return null;

    let lang: string | null = null;
    let input: tf.Tensor | undefined;
    let out: tf.Tensor | tf.Tensor[] | undefined;
    try {
      input = tf.tensor([text]);
      out = await model.executeAsync([input]);
      const results = Array.isArray(out) ? out : [out];
      const scores = results[0];
      const classes = results[1];

      const scoreArr = (await scores.data()) as Float32Array;
      const classArr = (await classes.data()) as unknown as string[];

      const rows: { id: string; conf: number }[] = [];
      const n = Math.min(scoreArr.length, classArr.length);
      for (let i = 0; i < n; i++) {
        const id = classArr[i];
        if (MODEL_TO_LANG[id]) {
          rows.push({ id, conf: adjust(id, scoreArr[i]) });
        }
      }
      rows.sort((a, b) => b.conf - a.conf);
      if (rows.length) {
        const top = rows[0];
        const second = rows[1]?.conf ?? -Infinity;
        const longEnough = text.length >= SHORT_LENGTH;
        // 长文本沿用 VS Code 的 0.2 阈值；短文本放宽(阈值 0.1)但要求领先第二名足够多，避免乱猜
        const ok = longEnough
          ? top.conf >= MIN_CONF
          : top.conf >= RELAX_CONF && top.conf - second >= 0.05;
        if (ok) lang = MODEL_TO_LANG[top.id] ?? null;
      }
    } catch (e) {
      console.warn("[langModel] runModel 失败", e);
    } finally {
      input?.dispose();
      if (out) {
        const results = Array.isArray(out) ? out : [out];
        results.forEach((r) => r.dispose());
      }
    }

    cache.set(key, lang);
    if (cache.size > CACHE_LIMIT) {
      const first = cache.keys().next().value;
      if (first !== undefined) cache.delete(first);
    }
    return lang;
  } finally {
    lastUseAt = Date.now();
    activeDetects -= 1;
    if (activeDetects === 0) scheduleIdleUnload();
  }
}

const inflight = new Map<number, Promise<void>>();
const attempted = new Set<number>();

function patchKind(id: number, kind: EntryKind) {
  useClipboardStore.setState((st) => {
    const cur = st.entries[id];
    if (!cur) return st;
    return { entries: { ...st.entries, [id]: { ...cur, kind } } };
  });
}

/**
 * 对代码条目跑一次模型检测，命中则把 kind 升级为 code:{lang} 并写回数据库。
 * 模型为权威：即使已有 Rust 启发式结果也会复核并覆盖。
 */
export async function ensureLang(entry: ClipboardEntry): Promise<void> {
  if (!isCodeKind(entry.kind)) return;
  if (attempted.has(entry.id)) return;
  const awaited = inflight.get(entry.id);
  if (awaited) {
    await awaited;
    return;
  }

  const run = (async () => {
    let sample = (entry.text ?? "").trim();
    if (!sample) {
      sample = ((await api.getEntryText(entry.id)) ?? "").trim();
    }
    attempted.add(entry.id);
    if (sample.length < MIN_CONTENT) return;
    const lang = await detectLang(sample);
    if (!lang) return;
    if (codeLang(entry.kind) === lang) return;
    try {
      await api.setEntryKind(entry.id, lang);
      patchKind(entry.id, `code:${lang}`);
    } catch (e) {
      console.warn("[langModel] 写回语言失败", e);
    }
  })();

  inflight.set(entry.id, run);
  try {
    await run;
  } finally {
    inflight.delete(entry.id);
  }
}