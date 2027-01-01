/**
 * DeepLX-compatible translation API for Cloudflare Pages (Advanced Mode / _worker.js)
 *
 * 单文件部署：把本文件（_worker.js）直接上传到 Cloudflare Pages 即可。
 * 路由：
 *   GET  /                 服务说明页
 *   GET  /admin            图形化配置面板
 *   GET  /admin/api/config 读取配置（需要管理口令，若已设置 token）
 *   POST /admin/api/config 保存配置（存到 KV 命名空间 DLX_CONFIG）
 *   POST /translate        DeepLX 兼容接口（text 支持字符串或数组）
 *   POST /v2/translate     DeepL 官方 API 兼容接口（JSON / form 均可）
 *
 * 配置项（保存在 KV 的 "config" 键）：
 *   token             访问令牌，空 = 不校验
 *   officialApiKey    官方 DeepL API Key（:fx 结尾为 Free 版）
 *   officialMode      fallback | primary | off
 *   defaultTargetLang 默认目标语言（请求未带 target_lang 时使用）
 *   maxTextLength     单次请求最大字符数（100~1500，上游匿名接口硬上限 1500）
 *   cacheEnabled      是否开启边缘译文缓存（Cache API）
 *   cacheTTL          缓存时间（秒）
 */

const DEFAULTS = {
  token: "",
  cacheEnabled: true,
  cacheTTL: 86400,
  maxTextLength: 1500,
  defaultTargetLang: "",
  officialApiKey: "",
  officialMode: "fallback",
};

const KV_KEY = "config";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, DeepL-Auth-Key, X-Admin-Token",
};

/* ---------------- 工具函数 ---------------- */

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}

function html(body) {
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS,
    },
  });
}

function genId() {
  return (Math.floor(Math.random() * 899999) + 100000) * 1000;
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function getCache() {
  try {
    if (typeof caches !== "undefined" && caches.default) return caches.default;
  } catch (e) {}
  return null;
}

async function cacheGet(keyUrl) {
  const cache = getCache();
  if (!cache) return null;
  try {
    const res = await cache.match(new Request(keyUrl, { method: "GET" }));
    if (!res) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

async function cachePut(keyUrl, value, ttl) {
  const cache = getCache();
  if (!cache) return;
  try {
    const t = Math.max(60, Math.min(31536000, Number(ttl) || 86400));
    const res = new Response(JSON.stringify(value), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=" + t,
      },
    });
    await cache.put(new Request(keyUrl, { method: "GET" }), res);
  } catch (e) {}
}

/* ---------------- 配置读写 ---------------- */

async function loadConfig(env) {
  const cfg = Object.assign({}, DEFAULTS);
  const kv = env && env.DLX_CONFIG;
  if (!kv) return cfg;
  try {
    const raw = await kv.get(KV_KEY);
    if (raw) Object.assign(cfg, JSON.parse(raw));
  } catch (e) {}
  return cfg;
}

async function persistConfig(env, cfg) {
  const kv = env && env.DLX_CONFIG;
  if (!kv) return false;
  await kv.put(KV_KEY, JSON.stringify(cfg));
  return true;
}

function applyConfigPatch(current, body) {
  const out = Object.assign({}, current);
  if (!body || typeof body !== "object") return out;
  if (typeof body.token === "string") out.token = body.token.trim();
  if (typeof body.cacheEnabled === "boolean") out.cacheEnabled = body.cacheEnabled;
  if (body.cacheTTL !== undefined && body.cacheTTL !== null && body.cacheTTL !== "") {
    const n = parseInt(body.cacheTTL, 10);
    if (Number.isFinite(n)) out.cacheTTL = Math.max(60, Math.min(31536000, n));
  }
  if (body.maxTextLength !== undefined && body.maxTextLength !== null && body.maxTextLength !== "") {
    const n = parseInt(body.maxTextLength, 10);
    if (Number.isFinite(n)) out.maxTextLength = Math.max(100, Math.min(1500, n));
  }
  if (typeof body.defaultTargetLang === "string") {
    out.defaultTargetLang = body.defaultTargetLang.trim().toUpperCase();
  }
  if (typeof body.officialApiKey === "string") out.officialApiKey = body.officialApiKey.trim();
  if (["off", "fallback", "primary"].includes(body.officialMode)) out.officialMode = body.officialMode;
  return out;
}

/* ---------------- 语言代码映射 ---------------- */

const TARGET_LANG_MAP = {
  AR: "ar", BG: "bg", CS: "cs", DA: "da", DE: "de", "DE-CH": "de-CH", EL: "el",
  "EN-GB": "en-GB", "EN-US": "en-US", ES: "es", "ES-419": "es-419", ET: "et",
  FI: "fi", FR: "fr", "FR-CA": "fr-CA", HE: "he", HU: "hu", ID: "id", IT: "it",
  JA: "ja", KO: "ko", LT: "lt", LV: "lv", NB: "nb", NL: "nl", PL: "pl",
  "PT-BR": "pt-BR", "PT-PT": "pt-PT", RO: "ro", RU: "ru", SK: "sk", SL: "sl",
  SV: "sv", TR: "tr", UK: "uk", VI: "vi",
  ZH: "zh-Hans", "ZH-HANS": "zh-Hans", "ZH-HANT": "zh-Hant",
  EN: "en-US", PT: "pt-BR",
};

function resolveTargetLang(code) {
  const upper = String(code || "").trim().toUpperCase();
  if (TARGET_LANG_MAP[upper]) return TARGET_LANG_MAP[upper];
  return upper.toLowerCase();
}

function resolveSourceLang(code) {
  const upper = String(code || "").trim().toUpperCase();
  if (!upper || upper === "AUTO") return "";
  if (upper === "ZH" || upper === "ZH-HANS" || upper === "ZH-HANT") return "zh";
  if (upper === "EN" || upper === "EN-US" || upper === "EN-GB") return "en";
  if (upper === "PT" || upper === "PT-BR" || upper === "PT-PT") return "pt";
  return upper.toLowerCase();
}

/* ---------------- 上游：DeepL 免费 oneshot 接口 ---------------- */

async function oneshotTranslate(texts, srcCode, tgtCode) {
  const body = { text: texts, target_lang: tgtCode, usage_type: "translate" };
  if (srcCode) body.source_lang = srcCode;

  let res;
  try {
    res = await fetch("https://oneshot-free.www.deepl.com/v1/translate", {
      method: "POST",
      headers: {
        Authorization: "None",
        "Content-Type": "application/json; charset=utf-8",
        Accept: "*/*",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    return { code: 503, message: "upstream error: " + ((e && e.message) || String(e)) };
  }

  if (res.status === 429) {
    return {
      code: 429,
      message: "too many requests, your IP has been blocked by DeepL temporarily, please don't request it frequently in a short time",
    };
  }
  if (!res.ok) {
    return { code: 503, message: "request failed with status code: " + res.status };
  }

  let data = null;
  try {
    data = await res.json();
  } catch (e) {
    return { code: 503, message: "Translation failed" };
  }
  const trs = data && Array.isArray(data.translations) ? data.translations : null;
  if (!trs || trs.length !== texts.length) {
    return { code: 503, message: "Translation failed" };
  }
  return { code: 200, translations: trs };
}

/* ---------------- 上游：官方 DeepL API（可选兜底） ---------------- */

async function officialTranslate(texts, srcCode, tgtCode, apiKey) {
  const base = apiKey.endsWith(":fx") ? "https://api-free.deepl.com" : "https://api.deepl.com";
  const body = { text: texts, target_lang: tgtCode.toUpperCase() };
  if (srcCode) body.source_lang = srcCode.toUpperCase();

  let res;
  try {
    res = await fetch(base + "/v2/translate", {
      method: "POST",
      headers: {
        Authorization: "DeepL-Auth-Key " + apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    return { code: 503, message: "official api error: " + ((e && e.message) || String(e)) };
  }

  if (res.status === 429) return { code: 429, message: "official api: too many requests" };
  if (res.status === 456) return { code: 456, message: "official api: quota for user has been reached" };
  if (!res.ok) {
    let msg = "";
    try {
      const j = await res.json();
      msg = (j && j.message) || "";
    } catch (e) {}
    return { code: 503, message: "official api failed: " + res.status + (msg ? " " + msg : "") };
  }

  let data = null;
  try {
    data = await res.json();
  } catch (e) {
    return { code: 503, message: "official api: Translation failed" };
  }
  const trs = data && Array.isArray(data.translations) ? data.translations : null;
  if (!trs || trs.length !== texts.length) {
    return { code: 503, message: "official api: unexpected response" };
  }
  return {
    code: 200,
    translations: trs.map((x) => ({
      text: x.text,
      detected_source_language: x.detected_source_language,
    })),
  };
}

/* ---------------- 上游调度（免费 + 官方 Key） ---------------- */

async function runUpstream(sendTexts, srcCode, tgtCode, cfg) {
  const mode = cfg.officialApiKey ? cfg.officialMode : "off";

  if (mode === "primary") {
    const off = await officialTranslate(sendTexts, srcCode, tgtCode, cfg.officialApiKey);
    if (off.code === 200) return Object.assign(off, { method: "Pro" });
    const free = await oneshotTranslate(sendTexts, srcCode, tgtCode);
    if (free.code === 200) return Object.assign(free, { method: "Free" });
    return off.code === 429 ? off : free;
  }

  const free = await oneshotTranslate(sendTexts, srcCode, tgtCode);
  if (free.code === 200) return Object.assign(free, { method: "Free" });

  if (mode === "fallback" && cfg.officialApiKey) {
    const off = await officialTranslate(sendTexts, srcCode, tgtCode, cfg.officialApiKey);
    if (off.code === 200) return Object.assign(off, { method: "Pro" });
    if (off.code === 429 && free.code !== 429) return off;
  }
  return free;
}

/* ---------------- 核心翻译（空白保留 / 长度校验 / 缓存） ---------------- */

async function coreTranslate(texts, srcCode, tgtCode, batch, cfg) {
  if (texts.length === 0) {
    return { ok: true, results: [], data: batch ? [] : "", source_lang: srcCode || "auto", method: "Free" };
  }

  const results = new Array(texts.length);
  const sendIndexes = [];
  const sendTexts = [];
  for (let i = 0; i < texts.length; i++) {
    if (texts[i].trim() === "") {
      results[i] = texts[i];
    } else {
      sendIndexes.push(i);
      sendTexts.push(texts[i]);
    }
  }
  if (sendTexts.length === 0) {
    return {
      ok: true,
      results: results,
      data: batch ? results : results[0],
      source_lang: srcCode || "auto",
      method: "Free",
    };
  }

  const totalLen = sendTexts.reduce((a, s) => a + s.length, 0);
  if (totalLen > cfg.maxTextLength) {
    return {
      ok: false,
      code: 413,
      message:
        "text exceeds maximum length: " +
        totalLen +
        " characters (anonymous oneshot limit is " +
        cfg.maxTextLength +
        ")",
    };
  }

  let cacheKey = null;
  if (cfg.cacheEnabled) {
    try {
      const h = await sha256Hex(JSON.stringify({ b: batch, s: srcCode, t: tgtCode, x: texts }));
      cacheKey = "https://dlx-cache.invalid/" + h;
      const cached = await cacheGet(cacheKey);
      if (cached && typeof cached.data !== "undefined") {
        return {
          ok: true,
          results: cached.results,
          data: cached.data,
          source_lang: cached.source_lang,
          method: cached.method,
          cached: true,
        };
      }
    } catch (e) {
      cacheKey = null;
    }
  }

  const up = await runUpstream(sendTexts, srcCode, tgtCode, cfg);
  if (!up || up.code !== 200) {
    return {
      ok: false,
      code: (up && up.code) || 503,
      message: (up && up.message) || "Translation failed",
    };
  }

  for (let k = 0; k < sendIndexes.length; k++) {
    const tr = up.translations[k];
    results[sendIndexes[k]] = tr && typeof tr.text === "string" ? tr.text : "";
  }

  const first = up.translations[0] || {};
  const detectedRaw = first.detected_source_language || srcCode || "auto";
  const out = {
    results: results,
    data: batch ? results : results[0],
    source_lang: String(detectedRaw).toLowerCase(),
    method: up.method || "Free",
  };

  if (cacheKey) {
    try {
      await cachePut(cacheKey, out, cfg.cacheTTL || 86400);
    } catch (e) {}
  }
  return Object.assign({ ok: true }, out);
}

/* ---------------- 请求解析 ---------------- */

async function readRequestPayload(request) {
  let raw;
  try {
    raw = await request.text();
  } catch (e) {
    return { error: true };
  }
  if (!raw) return { error: true };
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return { json: JSON.parse(trimmed) };
    } catch (e) {
      return { error: true };
    }
  }
  try {
    const params = new URLSearchParams(trimmed);
    const texts = params.getAll("text");
    if (texts.length === 0) return { error: true };
    return {
      json: {
        text: texts.length === 1 ? texts[0] : texts,
        target_lang: params.get("target_lang") || "",
        source_lang: params.get("source_lang") || "",
      },
    };
  } catch (e) {
    return { error: true };
  }
}

function normalizeTexts(j) {
  const t = j ? j.text : undefined;
  if (t === undefined || t === null) return { error: true };
  if (typeof t === "string") return { texts: [t], batch: false };
  if (Array.isArray(t)) {
    for (const x of t) {
      if (typeof x !== "string") return { error: true };
    }
    return { texts: t, batch: true };
  }
  return { error: true };
}

function getProvidedToken(request, url) {
  const h = request.headers.get("authorization") || "";
  const m = h.match(/^(Bearer|DeepL-Auth-Key)\s+(.+)$/i);
  if (m) return m[2].trim();
  const q = url.searchParams.get("token");
  if (q) return q.trim();
  return h.trim();
}

/* ---------------- 路由处理：翻译 ---------------- */

async function handleTranslate(request, url, env, isV2) {
  if (request.method !== "POST") return json({ code: 405, message: "Method Not Allowed" }, 405);

  const cfg = await loadConfig(env);
  if (cfg.token) {
    const provided = getProvidedToken(request, url);
    if (provided !== cfg.token) return json({ code: 401, message: "Invalid access token" }, 401);
  }

  const payload = await readRequestPayload(request);
  if (payload.error) return json({ code: 400, message: "Invalid request payload" }, 400);
  const j = payload.json || {};

  const norm = normalizeTexts(j);
  if (norm.error) return json({ code: 400, message: "Invalid request payload" }, 400);
  const texts = norm.texts;
  const batch = norm.batch;

  const th = j.tag_handling;
  if (th !== undefined && th !== null && th !== "" && th !== "html" && th !== "xml") {
    return json(
      { code: 400, message: "Invalid tag_handling value. Allowed values are 'html' and 'xml'." },
      400
    );
  }

  const rawTarget = String(j.target_lang || cfg.defaultTargetLang || "").trim();
  if (!rawTarget) return json({ code: 400, message: "target_lang is required" }, 400);
  if (rawTarget.toLowerCase() === "auto") {
    return json({ code: 400, message: 'target_lang cannot be "auto"' }, 400);
  }
  const tgtCode = resolveTargetLang(rawTarget);
  const srcCode = resolveSourceLang(j.source_lang);

  const core = await coreTranslate(texts, srcCode, tgtCode, batch, cfg);
  if (!core.ok) return json({ code: core.code, message: core.message }, core.code);

  if (isV2) {
    const translations = core.results.map((t) => ({
      detected_source_language: String(core.source_lang || "auto").toUpperCase(),
      text: t,
    }));
    return json({ translations: translations });
  }

  return json({
    code: 200,
    id: genId(),
    alternatives: [],
    source_lang: String(core.source_lang || "auto").toUpperCase(),
    target_lang: rawTarget.toUpperCase(),
    method: core.method,
    data: core.data,
  });
}

/* ---------------- 路由处理：管理面板 API ---------------- */

async function handleAdminApi(request, url, env) {
  const cfg = await loadConfig(env);
  const given = (request.headers.get("x-admin-token") || url.searchParams.get("token") || "").trim();
  if (cfg.token && given !== cfg.token) {
    return json({ ok: false, message: "Unauthorized：需要正确的访问令牌" }, 401);
  }

  if (request.method === "GET") {
    return json({ ok: true, kv: !!(env && env.DLX_CONFIG), config: cfg });
  }

  if (request.method === "POST") {
    if (!(env && env.DLX_CONFIG)) {
      return json(
        {
          ok: false,
          message:
            "未绑定 KV：请在 Pages 项目 → 设置 → 绑定 添加 KV 命名空间，变量名 DLX_CONFIG（重命名后需重新部署）",
        },
        400
      );
    }
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ ok: false, message: "请求体不是合法 JSON" }, 400);
    }
    const next = applyConfigPatch(cfg, body);
    await persistConfig(env, next);
    return json({ ok: true, kv: true, config: next });
  }

  return json({ ok: false, message: "Method Not Allowed" }, 405);
}

/* ---------------- 页面 ---------------- */

const LANDING_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>DeepLX · Cloudflare Pages</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f5f6f8;color:#16181d}
.wrap{max-width:680px;margin:0 auto;padding:20px 16px 40px}
h1{font-size:22px;margin:8px 0 4px}
p{line-height:1.6;margin:6px 0;font-size:14px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:14px 16px;margin:12px 0}
.card h2{font-size:15px;margin:0 0 8px}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
pre{background:#0f172a;color:#e2e8f0;border-radius:10px;padding:12px;overflow:auto;font-size:12px;line-height:1.55;white-space:pre}
a.btn{display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 16px;border-radius:10px;font-weight:600;margin-top:6px}
.small{font-size:12px;color:#6b7280}
</style>
</head>
<body>
<div class="wrap">
<h1>DeepLX · Cloudflare Pages</h1>
<p class="small">DeepL 免费接口的代理服务，接口与 DeepLX 兼容。当前地址：<b id="origin"></b></p>
<a class="btn" href="/admin">打开配置面板 →</a>
<div class="card">
<h2>1. 翻译接口（DeepLX 兼容）</h2>
<pre>curl -X POST https://你的项目.pages.dev/translate \\
  -H "Content-Type: application/json" \\
  -d '{"text":"Hello, world!","source_lang":"EN","target_lang":"ZH"}'</pre>
<p class="small">text 支持字符串或数组；数组会原样对齐返回。source_lang 可省略或填 auto。</p>
</div>
<div class="card">
<h2>2. 翻译接口（DeepL 官方 API 兼容）</h2>
<pre>curl -X POST https://你的项目.pages.dev/v2/translate \\
  -H "Authorization: DeepL-Auth-Key 任意" \\
  -H "Content-Type: application/json" \\
  -d '{"text":["Hello, world!"],"target_lang":"ZH"}'</pre>
</div>
<div class="card">
<h2>3. 在沉浸式翻译中使用</h2>
<p class="small">设置 → 开发者设置 → 开启 Beta 测试特性 → 翻译服务选 DeepLX(Beta) → API URL 填：</p>
<pre id="apiurl">/translate</pre>
<p class="small">若在 /admin 设置了访问令牌：API URL 写成 <b>https://你的项目.pages.dev/translate?token=你的令牌</b>，或者请求头带 Authorization: Bearer 令牌。</p>
</div>
<p class="small">说明：本服务代理 DeepL 的免费匿名接口，高频请求会触发 429 限流。可在 /admin 配置官方 DeepL API Key 作为兜底，或开启边缘译文缓存来减少上游请求。</p>
</div>
<script>
(function () {
  document.getElementById("origin").textContent = location.origin;
  document.getElementById("apiurl").textContent = location.origin + "/translate";
})();
</script>
</body>
</html>`;

const ADMIN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>DeepLX 配置面板</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f5f6f8;color:#16181d}
.wrap{max-width:640px;margin:0 auto;padding:16px 14px 48px}
h1{font-size:20px;margin:6px 0 2px}
.sub{font-size:12px;color:#6b7280;margin:0 0 12px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:14px;margin:12px 0}
label{display:block;font-size:13px;font-weight:600;margin:12px 0 4px}
input[type=text],input[type=password],input[type=number],select{width:100%;padding:10px;border:1px solid #d1d5db;border-radius:8px;font-size:14px;background:#fff;color:inherit}
.hint{font-size:12px;color:#6b7280;margin:4px 0 0;line-height:1.5}
.check{display:flex;align-items:center;gap:8px;font-weight:600;font-size:13px}
.check input{width:auto}
.actions{display:flex;gap:10px;margin-top:16px}
button{flex:1;padding:11px 12px;border:0;border-radius:10px;font-size:15px;font-weight:600;background:#2563eb;color:#fff}
button.ghost{background:#e5e7eb;color:#111}
.banner{display:none;background:#fef3c7;border:1px solid #fcd34d;color:#78350f;border-radius:10px;padding:10px 12px;font-size:13px;line-height:1.5;margin:10px 0}
.banner.show{display:block}
.toast{position:fixed;left:50%;bottom:24px;transform:translate(-50%,20px);background:#111;color:#fff;padding:10px 16px;border-radius:10px;font-size:14px;opacity:0;pointer-events:none;transition:.25s;max-width:86vw}
.toast.show{opacity:1;transform:translate(-50%,0)}
.toast.err{background:#b91c1c}
.toast.ok{background:#166534}
</style>
</head>
<body>
<div class="wrap">
  <h1>DeepLX 配置面板</h1>
  <p class="sub">保存后立即生效，无需重新部署。配置保存在 KV 命名空间 DLX_CONFIG。</p>
  <div id="banner" class="banner"></div>

  <div class="card">
    <label for="token">访问令牌（API Token）</label>
    <input id="token" type="text" placeholder="留空 = 不校验，任何人可调用" autocomplete="off">
    <p class="hint">设置后调用需带请求头 <b>Authorization: Bearer 令牌</b> 或 URL 加 <b>?token=令牌</b>；它同时也是打开本面板的管理口令——设置后要重新读取配置，请先把令牌填进上面这一栏再点“重新读取”。</p>

    <label for="officialApiKey">官方 DeepL API Key（可选）</label>
    <input id="officialApiKey" type="password" placeholder="Free 版以 :fx 结尾；留空 = 不使用" autocomplete="off">
    <p class="hint">官方 API 有免费额度（Free 每月 50 万字符），用于兜底或优先通道。会按字符消耗官方额度。</p>

    <label for="officialMode">官方 Key 使用方式</label>
    <select id="officialMode">
      <option value="fallback">fallback：免费接口失败或 429 时改用官方 Key</option>
      <option value="primary">primary：优先用官方 Key，失败再用免费接口</option>
      <option value="off">off：不使用官方 Key</option>
    </select>

    <label for="defaultTargetLang">默认目标语言（请求没带 target_lang 时使用）</label>
    <select id="defaultTargetLang">
      <option value="">不设置（要求请求必须带 target_lang）</option>
      <option value="ZH-HANS">中文（简体）</option>
      <option value="ZH-HANT">中文（繁体）</option>
      <option value="EN-US">英语</option>
      <option value="JA">日语</option>
      <option value="KO">韩语</option>
      <option value="FR">法语</option>
      <option value="DE">德语</option>
      <option value="ES">西班牙语</option>
      <option value="RU">俄语</option>
      <option value="PT-BR">葡萄牙语（巴西）</option>
    </select>

    <label for="maxLength">单次请求最大字符数（100–1500）</label>
    <input id="maxLength" type="number" min="100" max="1500" step="10">

    <label class="check" for="cacheEnabled"><input id="cacheEnabled" type="checkbox"> 启用边缘译文缓存（推荐）</label>

    <label for="cacheTTL">缓存时间（秒）</label>
    <input id="cacheTTL" type="number" min="60" step="60">

    <div class="actions">
      <button id="btnSave" type="button">保存配置</button>
      <button id="btnLoad" type="button" class="ghost">重新读取</button>
    </div>
  </div>

  <div class="card">
    <p class="hint" style="margin-top:0">接口地址：<b>/translate</b>（DeepLX 格式）、<b>/v2/translate</b>（DeepL 官方 API 格式）。<br>沉浸式翻译 → 开发者设置开启 Beta → 翻译服务选 DeepLX(Beta) → API URL 填 <b id="apiurl"></b>（设了令牌则后面加 ?token=令牌）。</p>
  </div>
</div>
<div id="toast" class="toast"></div>

<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var adminToken = "";
  try { adminToken = sessionStorage.getItem("dlx_admin_token") || ""; } catch (e) {}

  function toast(msg, ok) {
    var el = $("toast");
    el.textContent = msg;
    el.className = "toast show " + (ok ? "ok" : "err");
    setTimeout(function () { el.className = "toast"; }, 2800);
  }

  function setBanner(msg) {
    var el = $("banner");
    if (!msg) { el.className = "banner"; el.textContent = ""; return; }
    el.textContent = msg;
    el.className = "banner show";
  }

  function fill(cfg) {
    $("token").value = cfg.token || "";
    $("officialApiKey").value = cfg.officialApiKey || "";
    $("officialMode").value = cfg.officialMode || "fallback";
    $("defaultTargetLang").value = cfg.defaultTargetLang || "";
    $("maxLength").value = cfg.maxTextLength || 1500;
    $("cacheEnabled").checked = cfg.cacheEnabled !== false;
    $("cacheTTL").value = cfg.cacheTTL || 86400;
  }

  async function load() {
    var t = $("token").value.trim();
    if (t) adminToken = t;
    var url = "/admin/api/config" + (adminToken ? "?token=" + encodeURIComponent(adminToken) : "");
    var res;
    try {
      res = await fetch(url, { headers: adminToken ? { "X-Admin-Token": adminToken } : {} });
    } catch (e) { toast("网络错误", false); return; }
    if (res.status === 401) {
      toast("需要正确的访问令牌：把令牌填入上方输入框后再点“重新读取”", false);
      return;
    }
    var data = await res.json().catch(function () { return null; });
    if (!data || !data.ok) { toast((data && data.message) || "读取失败", false); return; }
    fill(data.config || {});
    if (data.kv) setBanner("");
    else setBanner("⚠️ 尚未绑定 KV 命名空间 DLX_CONFIG：当前只能读取默认配置，保存会失败。请在 Cloudflare 控制台 → Workers 和 Pages → 你的 Pages 项目 → 设置 → 绑定 → 添加 → KV 命名空间，变量名填 DLX_CONFIG，保存后重新部署一次。");
    toast("已读取配置", true);
  }

  async function save() {
    var body = {
      token: $("token").value.trim(),
      officialApiKey: $("officialApiKey").value.trim(),
      officialMode: $("officialMode").value,
      defaultTargetLang: $("defaultTargetLang").value,
      maxTextLength: Number($("maxLength").value || 0),
      cacheEnabled: $("cacheEnabled").checked,
      cacheTTL: Number($("cacheTTL").value || 0)
    };
    var headers = { "Content-Type": "application/json" };
    if (adminToken) headers["X-Admin-Token"] = adminToken;
    var res;
    try {
      res = await fetch("/admin/api/config", { method: "POST", headers: headers, body: JSON.stringify(body) });
    } catch (e) { toast("网络错误", false); return; }
    if (res.status === 401) { toast("管理令牌不正确，不能保存", false); return; }
    var data = await res.json().catch(function () { return null; });
    if (!data || !data.ok) { toast((data && data.message) || "保存失败", false); return; }
    adminToken = body.token;
    try { sessionStorage.setItem("dlx_admin_token", adminToken); } catch (e) {}
    fill(data.config || body);
    setBanner("");
    toast("已保存", true);
  }

  $("btnLoad").addEventListener("click", load);
  $("btnSave").addEventListener("click", save);
  $("apiurl").textContent = location.origin + "/translate";
  load();
})();
</script>
</body>
</html>`;

/* ---------------- 入口 ---------------- */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let path = url.pathname.replace(/\/+$/, "");
    if (!path) path = "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (request.method === "GET" && path === "/") return html(LANDING_HTML);

    if (path === "/admin") {
      if (request.method !== "GET") return json({ code: 405, message: "Method Not Allowed" }, 405);
      return html(ADMIN_HTML);
    }

    if (path === "/admin/api/config") return handleAdminApi(request, url, env);

    if (path === "/translate" || path === "/v2/translate") {
      if (request.method !== "POST") return json({ code: 405, message: "Method Not Allowed" }, 405);
      return handleTranslate(request, url, env, path === "/v2/translate");
    }

    return json({ code: 404, message: "Path not found" }, 404);
  },
};
