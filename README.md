# Bad.news 站点源（HentaiPark · apiVersion 2）

参考 [fengtingye/hentaipark-sources](https://github.com/fengtingye/hentaipark-sources) 的仓库结构与插件写法，为 **https://bad.news/** 编写的 `type: 'video'` 站点插件。

## 文件

| 路径 | 说明 |
| --- | --- |
| `index.json` | 源索引：`key / version / minAppVersion / type / category / file / sha256` |
| `assets/sources/badnews.js` | 插件本体（`key: badnews`，version `0.1.1`，minAppVersion `0.13.6`） |
| `test/browser-verify.js` | 真实请求验证脚本（Park shim + 逐项断言，在浏览器页面上下文里跑） |
| `test/verify-result.json` | 最近一次验证的原始结果（15 万字节，供复查） |
| `tools/serve.mjs` | 本地静态服务器（`node tools/serve.mjs 8899`），验证脚本经它加载插件 |

## 插件概览

- **类型**：`type: 'video'`，`category: 'adult'`，`browseLayout: 'grid'`，`defaultFeed: 'hot'`。
- **域名与权限**：`domains: ['bad.news']`；`network: { mode: 'auto', vpnHint: true }`；`media: { mode: 'native', origin: 'https://bad.news' }`（MP4 与 HLS 都走原生会话拉流）。封面 CDN（`pbs.twimg.com`、`v.hersav.me`）不进 `domains`，按协议由图片管线直接取公网 HTTPS。
- **feed**（7 路，均支持 `/page-<n>` 分页与 `hasNext`）：

  | key | 标签 | 路径 |
  | --- | --- | --- |
  | `hot` | 热门 | `/sort-hot` |
  | `latest` | 最新 | `/sort-new` |
  | `score` | 高分 | `/sort-score` |
  | `better` | 精选 | `/sort-better` |
  | `short` | 短视频 | `/tag/porn` |
  | `long` | 长视频 | `/tag/long-porn` |
  | `dm` | H 动漫 | `/dm` |

- **search**：`/search/q-{关键词}/via-log/page-n`，关键词走 `encodeURIComponent`。
- **detail**：帖子走 `/t/{id}`（`og:title`/`og:image`、作者、时间、分数、标签）；H 动漫走 `/dm/play/id-{n}`（`h1.title`、`og:image`、`简介：` 段、`/dm/tag/*` 标签，标签尾部计数括号已剥离）。
- **videos**：
  - 帖子：解析 `video[data-id="{id}"]` 的 `data-source`；若是 master m3u8，则再拉一次清单，按 `#EXT-X-STREAM-INF` 的 `RESOLUTION` 展开成多档（实测 1440P / 720P / 360P / 270P），`format: 'hls'`，最高档 `preferred: true`。
  - H 动漫：`data-source` 为直链 mp4，返回单条 `{ quality: 1080, label: '原画' }`，省略 `format`。
  - 取不到媒体时 `log({ reason: 'NO_VIDEO' })` 并抛 `UNSUPPORTED`。
- **错误处理**：`404 → NOT_FOUND`；真挑战页（`Just a moment` / `_cf_chl_opt` / `cf-browser-verification`）→ `CLOUDFLARE`；其余非 2xx → `HTTP` 带 `{status}` 参数。**不再把普通页面里的 `challenge-platform` 脚本误判成拦截**（这一条是 0.1.0 → 0.1.1 的主要修复）。
- **i18n**：简体中文原文 + `zh-Hant / ja / ko / en / es / ru / ar` 七语言，覆盖 15 条界面串。

## 实测结果（2026-12-01，browser 上下文直连 bad.news）

| 项目 | 结果 |
| --- | --- |
| `feed('hot')` | 25 条，`hasNext: true`，第 2 页 25 条，与第 1 页重复 1 条 |
| `feed('latest')` | 25 / 25，重复 0（`hot` 首测时重复 10，属站点实时排序抖动） |
| `feed('score')` | 25 / 25，重复 0 |
| `feed('better')` | 24 / 24，重复 0 |
| `feed('short')` | 25 / 25，重复 2 |
| `feed('long')` | 25 / 25，重复 0 |
| `feed('dm')` | 30 / 30，重复 0 |
| `search({keyword:'硬干'})` | 第 1 页 25 条、第 2 页 25 条，`hasNext: true` |
| `detail('6623555')` | 标题、`https://pbs.twimg.com/...jpg` 封面、作者 `Love Bite`、标签 `porn` |
| `videos('6623555')` | 4 档 HLS（1440P/720P/360P/270P），首个变体清单 `#EXTM3U`，HTTP 206 |
| `detail('dm15682')` | 标题、`v.hersav.me` 封面、`简介：` 正文、4 个标签 |
| `videos('dm15682')` | mp4 直链，HTTP 206，`ftyp` 头，`content-type: video/mp4` |
| 封面解码 | `1199×674`、`640×360`、`268×394` 均正常 |

跑验证：

```bash
node tools/serve.mjs 8899          # 另开一个终端
# 浏览器打开 https://bad.news/ 后在页面上下文里执行：
#   window.__VERIFY_HOST='http://127.0.0.1:8899'
#   取 /test/browser-verify.js，new Function('return (async()=>{...})()') 执行
```

`test/browser-verify.js` 自带 Park shim（`html.parse/text`、`url.parse/site/response`、`utils.parseCount/rateLimiter`、`error`）与带 20 秒超时的 `http` 垫片，逐项打印 `{ok, ms, value | error, code}`。

## 已知取舍

- `linkPatterns` 只覆盖帖子 `/t/{数字}`；`/dm/play/id-{n}` 没有加入，因为 `resolveLink` 需要把 `dm{n}` 形式还原成播放页 URL，当前插件靠 feed 提供的 `dm{n}` id 工作，从外部链接进入 H 动漫作品暂不解析。
- 站点 `/av` 是 302 跳转到第三方以图搜片引擎（`whos.tv`），**不是**内容列表，故未做成 feed。
- 媒体直链带时效（twitter `?tag=29`、hersav `md5/expires`），每次播放都重新解析，不做长缓存。
- 站点对部分路径有 Cloudflare 挑战；`network.mode: 'auto'` 会在原生请求被拦时用浏览器会话重试一次，仍失败则抛 `CLOUDFLARE` 由应用给出「去验证」入口。
- `test/verify-result.json` 是原始验证产物（含正文标题等站点内容），发布仓库时可按需剔除。
