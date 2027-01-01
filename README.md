---
author: Cherry Studio
AIGC:
  Label: "1"
  ContentProducer: CherryStudio
  ProduceID: 01a2d1b0-65ce-7208-984b-3d8e7c26612a
  ReservedCode1: ""
  ContentPropagator: CherryStudio
  PropagateID: 01a2d1b0-65ce-7208-984b-3d8e7c26612a
  ReservedCode2: ""
---
# DeepLX · Cloudflare Pages 部署包（带图形化配置面板）

把 DeepL 的免费匿名 oneshot 接口封装成 DeepLX 兼容 API 的 Cloudflare Pages 项目。
**单文件 `_worker.js`**：接口 + 管理面板 + 说明页全部内嵌，支持在网页上可视化修改配置（保存在 Cloudflare KV）。

## 包内文件

| 文件 | 说明 |
|---|---|
| `_worker.js` | 核心文件（Pages Advanced Mode）。上传它即可部署 |
| `README.md` | 本说明（上传时可不传；若上传会被当作普通静态文件公开访问，无敏感内容） |

## 功能特性

- `POST /translate` — DeepLX 兼容接口
  - `text` 支持**字符串**或**字符串数组**（数组按位置对齐返回）
  - `source_lang` 可省略或填 `auto`；`target_lang` 支持 `ZH / ZH-HANS / ZH-HANT / EN / EN-US / JA / KO …` 等缩写自动映射到 DeepL 代码
  - 空白段落原样保留，不发往上游
  - 整个请求总字符数超过上限（默认 1500，可配置）时返回 `413`
  - 上游被限流返回 `429` 和说明；其他失败返回 `503`
- `POST /v2/translate` — DeepL 官方 API 兼容接口（JSON 或 x-www-form-urlencoded 均可）
- `GET /` — 使用说明页
- `GET /admin` — **图形化配置面板**（改完即时生效，无需重新部署）
- 配置持久化在 KV 命名空间（绑定名 `DLX_CONFIG`）
- 可选：边缘译文缓存（减少上游请求、降低 429）
- 可选：官方 DeepL API Key 兜底 / 优先通道（Free 版 `:fx` 结尾自动识别）
- 完整 CORS，任何来源都可调用

## 部署步骤（Cloudflare 控制台，手机浏览器也能操作）

### 1. 上传 `_worker.js` 创建 Pages 项目

1. 登录 Cloudflare 控制台 → 左侧 **Workers 和 Pages**
2. **创建** → 选 **Pages** → 选 **直接上传 / Upload assets**
3. 项目名填例如 `deeplx-pages`
4. 上传包含 `_worker.js` 的文件夹（或直接把 `_worker.js` 拖进去）
5. 点部署 → 得到地址 `https://deeplx-pages.pages.dev`

> 部署完打开 `https://deeplx-pages.pages.dev/` 应能看到说明页，`/admin` 能打开配置面板。

### 2. 创建 KV 命名空间

左侧 **存储和数据库（Storage & Databases）→ KV → 创建命名空间**，名字例如 `deeplx-config`。

### 3. 给 Pages 项目绑定 KV（必须，否则配置无法保存）

Pages 项目 → **设置（Settings）→ 绑定（Bindings）→ 添加 → KV 命名空间**

- **变量名**：`DLX_CONFIG`（必须一字不差）
- 选择刚建的 KV 命名空间
- 保存（Production 和 Preview 环境都建议添加）

> ⚠️ 添加绑定后需要**重新部署一次**才会生效：在 Deployments 里重试，或再执行一次上传。

### 4. 打开管理面板修改配置

访问 `https://<你的项目>.pages.dev/admin`：

- 设置访问令牌、官方 DeepL API Key、默认目标语言、最大字符数、缓存开关与时长
- 点「保存配置」，立即生效
- 若面板顶部提示未绑定 KV，请回第 3 步

### 5. 测试

```bash
curl -X POST https://<你的项目>.pages.dev/translate \
  -H "Content-Type: application/json" \
  -d '{"text":"Hello, world!","source_lang":"EN","target_lang":"ZH"}'
```

成功返回：

```json
{"code":200,"id":123456000,"alternatives":[],"source_lang":"EN","target_lang":"ZH","method":"Free","data":"你好, 世界！"}
```

### 命令行部署（可选）

```bash
npm i -g wrangler
wrangler login
wrangler pages deploy . --project-name=deeplx-pages
```

（KV 绑定仍需到控制台设置，或配合 wrangler 配置文件。）

## 管理面板可配置项

| 配置项 | 说明 | 默认值 |
|---|---|---|
| 访问令牌 `token` | 空 = 匿名可调；非空时调用需带 `Authorization: Bearer <token>` / `DeepL-Auth-Key <token>` 或 URL 加 `?token=<token>`；同时作为管理面板口令 | 空 |
| 官方 DeepL API Key `officialApiKey` | 可选；Free 版以 `:fx` 结尾 | 空 |
| 官方 Key 使用方式 `officialMode` | `fallback`（免费接口失败或 429 时改用官方 Key）/ `primary`（优先官方 Key）/ `off` | `fallback` |
| 默认目标语言 `defaultTargetLang` | 请求未带 `target_lang` 时使用 | 空（必须带） |
| 单次请求最大字符数 `maxTextLength` | 100–1500（上游匿名接口硬上限 1500） | 1500 |
| 边缘译文缓存 `cacheEnabled` | 用 Cache API 缓存成功译文，同一数据中心内命中直接返回 | 开启 |
| 缓存时间 `cacheTTL` | 60–31536000 秒 | 86400 |

## 在沉浸式翻译中使用

1. 设置 → **开发者设置** → 开启 **Beta 测试特性**
2. 翻译服务选 **DeepLX(Beta)**，API URL 填：

```
https://<你的项目>.pages.dev/translate
```

如果设置了访问令牌：

```
https://<你的项目>.pages.dev/translate?token=你的令牌
```

3. **每秒最大请求数**建议 1~2，**每次请求最大文本长度**不超 1500，避免 429。

## 常用请求示例

DeepLX 格式（数组批量）：

```bash
curl -X POST https://<你的项目>.pages.dev/translate \
  -H "Content-Type: application/json" \
  -d '{"text":["Hello","Good morning"],"target_lang":"ZH-HANS"}'
```

返回 `"data":["你好","早上好"]`（位置对齐）。

DeepL 官方 API 兼容格式：

```bash
curl -X POST https://<你的项目>.pages.dev/v2/translate \
  -H "Content-Type: application/json" \
  -d '{"text":["Hello, world!"],"target_lang":"ZH"}'
```

返回：

```json
{"translations":[{"detected_source_language":"EN","text":"你好, 世界！"}]}
```

## 注意事项与已知限制

- 上游是 DeepL 免费匿名接口（`oneshot-free.www.deepl.com`），**并非官方授权**，高频或共享 Cloudflare 出口 IP 时可能 429；可开缓存、调低频率，或在 `/admin` 配置官方 API Key 兜底。
- 译文缓存是 Cloudflare **数据中心级**（每个机房独立），不是全站共享。
- 不支持 `/v1/translate`（Pro dl_session 会话）；请求里的 `tag_handling` 只校验取值（`html`/`xml`），不做标签处理。
- `*.pages.dev` 域名在国内部分网络可能不稳定，建议在 Pages 项目里绑定自己的自定义域名。
- KV 计费按 Cloudflare 免费额度即可满足个人使用；Cache API 无额外费用。

## 常见问题

| 现象 | 原因 / 解决 |
|---|---|
| 面板顶部提示未绑定 KV，保存报“未绑定 KV” | 按部署第 2、3 步创建 KV 并绑定 `DLX_CONFIG`，绑定后重新部署一次 |
| 401 `Invalid access token` | 请求没带令牌或带错；加 `?token=xxx` 或 `Authorization: Bearer xxx` |
| 429 `too many requests…` | DeepL 限流：等几分钟再试、换网络/节点、调低请求频率，或配置官方 Key 兜底 |
| 413 `text exceeds maximum length` | 单次请求总字符超限，拆分文本分批发送 |
| 503 `Translation failed` | 上游异常或单条结果缺失；稍后重试，或看是否网络受限 |
| `/admin` 打不开 404 | 确认上传的是 `_worker.js`（不是 `_worker.txt`），且位于上传目录根目录 |
| 想换默认代理上游/加参数 | 改 `_worker.js` 后重新上传即可，配置在 KV 中无需重部署 |
