# SillyTavernWebLauncher：不需要服务端的浏览器版 SillyTavern

**非官方项目**，与 SillyTavern 团队无关。在线版由 GitHub Actions 自动构建：<https://slothla.github.io/SillyTavernWebLauncher/>

把 SillyTavern 的前端原样搬到静态站上，用一个 Service Worker 顶替它的 Node 服务端。
角色、聊天、设置、世界书、预设、密钥都存在浏览器的 IndexedDB 里，模型请求由浏览器直接发给服务商。

状态：**概念验证**，对着 SillyTavern 1.20.1 做的。能玩，但离"可以放心长期用"还差下面"没做的"那一节。

## 原理

```
index.html        引导页：第一次打开时注册 sw.js，接管后刷新
sw.js             假服务端：拦截 /api/*、/thumbnail、/characters/* 等请求
stweb-data/       st-index.html（酒馆原来的首页）、fixtures.json（全新安装时真服务端的默认回答）
其余              SillyTavern 的 public/ 目录，一个字没改；lib.js 换成了真服务端编译出来的那份
```

- 酒馆前端发 `/api/...` 请求时，`sw.js` 先查自己实现的接口，再查 `fixtures.json` 里录下来的默认回答，都没有就回一个空对象并记到 `/stweb-data/unhandled`（调试用）。
- 聊天补全不经过任何中转：`sw.js` 把酒馆的请求改写成 OpenAI 兼容格式，直接 `fetch` 服务商。

## 构建

需要：Node 20+、Python 3 + Playwright、Chrome 或 Chromium。

```bash
git clone --depth 1 -b release https://github.com/SillyTavern/SillyTavern
(cd SillyTavern && npm install)
python3 build.py --st SillyTavern --out dist
# 想预置扩展（比如酒馆助手）：加 --extension /path/to/JS-Slash-Runner，可重复
```

构建时会把真服务端在一个临时数据目录上启动一次，录下首次启动的默认数据和编译好的 `lib.js`，然后关掉。产物约 660 个文件、43 MB；预置酒馆助手和提示词模板两个扩展后约 1080 个文件、65 MB。

仓库里的 `.github/workflows/build.yml` 在每次推送到 `main` 时做同样的事：拉取固定版本的 SillyTavern 和酒馆助手（版本号写在文件开头的 `env` 里），构建，在根路径和子路径各跑一遍冒烟测试，然后把产物强制推送到 `gh-pages` 分支。升级酒馆版本就是改那一行再推送。

## 部署

产物是纯静态文件，没有任何后端。

| 方式 | 做法 |
|---|---|
| 本机 | `python3 -m http.server 8030 --bind 127.0.0.1 --directory dist`，打开 `http://127.0.0.1:8030/` |
| GitHub Pages | 仓库 Settings → Pages → 来源选 `gh-pages` 分支。地址是 `用户名.github.io/仓库名/` |
| Cloudflare | 新建应用连到这个仓库：项目名 `sillytavernweblauncher`（要和 `wrangler.jsonc` 的 `name` 一致），构建命令留空，部署命令保持 `npx wrangler deploy`，关掉预览构建。第一次部署出来的是占位页；之后到 Settings → Build → Branch control 把生产分支改成 `gh-pages`，下一次发布后就是正式站点 |

换地址等于换了一个浏览器存储：在旧地址里导入的角色、聊天和 Key 不会出现在新地址。

Cloudflare 控制台里的 New deployment 按钮是手动上传文件，不是按分支重新部署；正式站点靠 `gh-pages` 分支收到新推送来触发构建。

硬性要求：

1. **https 或 localhost**。直接双击 `index.html`（`file://`）不行，浏览器不给 Service Worker。
2. 根路径和子路径都可以。酒馆本身假设自己在根路径；部署在 `域名/子目录/` 时，`sw.js` 会改写首页的 `<base>`、注入一份 import map，并给 `<script>` 地址加前缀（见 `sw.js` 里的 `indexResponse`）。根路径部署不启用这些。
3. **模型接口允许浏览器跨域**。不允许的接口会报"浏览器直连接口失败"。
4. 浏览器要支持 Service Worker 和 IndexedDB，不能是无痕模式。强制刷新（Ctrl+Shift+R）会绕过 Service Worker，回到引导页，普通刷新即可恢复。

## 已验证（无头 Chrome，同一套脚本分别跑真服务端和本构建，结果逐项对比）

- 首次启动、新手引导、默认角色和背景。
- 界面导入 V3 JSON 卡；卡内正则弹窗确认后，状态栏正则正常渲染。
- 连接自定义 OpenAI 兼容接口，流式回复；请求确实是浏览器直连（服务商侧看到的来源是本站，带预检）。
- 刷新后角色、聊天、密钥状态都还在。
- 接口级 18 项与真服务端一致：导入、合并属性、表单编辑、导出 PNG 再导入（卡数据、正则、内嵌世界书都在）、删除、聊天列表、预设保存与列出、世界书读写、密钥打码。
- 角色绑定世界书后，关键词触发的条目进入了发给模型的提示词。
- 部署在子路径（`/仓库名/`）时，上面的全流程同样通过。
- 首次打开默认就是 Chat Completion + OpenRouter，填 Key 即可连接；发给 OpenRouter 的请求带上了酒馆服务端会加的那些字段。
- 不支持的选项会被置灰：API 只留聊天补全，来源只留已接入的几种；已保存的设置若指向文本补全等，打开时自动切回聊天补全。
- 预置提示词模板 1.17.10.1：原样加载，`EjsTemplate.evalTemplate` 能执行 EJS。
- 预置酒馆助手 4.13.1：原样加载，`window.TavernHelper` 可用，卡里的 HTML 代码块被渲染进 iframe，iframe 里 `getVariables()` 调用成功。

测试脚本在 `tests/`，`mockllm.py` 是假的模型接口。

## 没做的 / 已知缺口

- **模型来源**：只接了 `custom`、`openai`、`openrouter`、`deepseek`（OpenAI 兼容格式）。OpenRouter 的 Authorize 一键登录只在根路径部署下可用，子路径（GitHub 项目站）下请直接粘贴 Key。Claude、Gemini 等需要格式转换的没做。文本补全（Kobold、textgen、NovelAI）没做。
- **Token 计数是估算**，不是真分词器。影响上下文预算的精度，不影响能不能聊。
- **群聊**没做（群列表恒为空）。
- **CHARX、YAML 卡**导入没做；从网址导入没做。
- **头像裁剪**被忽略，上传什么存什么。
- **扩展安装/更新**：浏览器里不能 git clone，扩展只能在构建时预置。
- **依赖服务端的功能**全都没有：向量、网页搜索、翻译、TTS 中转、生图中转、Horde、分类器、数据备份、多用户。
- **导出整站数据**还没做。现在只能逐个导出角色和聊天。清浏览器数据会全丢。
- **未在真实网络下验证的**：酒馆助手 iframe 里的 jQuery、Vue 是从 jsDelivr 加载的，测试环境屏蔽了这个域名，所以那部分没验证到；MVU 同理没测。
- 只在 Chromium 上测过。

## 安全

这个构建对卡脚本是完全放开的，和原版酒馆一样。不同的是这里连"服务端"都在同一个网页来源里：

- 卡脚本和扩展读得到本站存的 API Key。**只放限额的小 Key。**
- 不要和存有其他重要数据的站点放在同一个来源；最好连主域名都不同。

## 许可证

- SillyTavern 是 AGPL-3.0。本项目是它的衍生作品，同样按 AGPL-3.0 发布；公开部署时要提供对应源码（本仓库加上所用的 SillyTavern 版本号）。
- 提示词模板（ST-Prompt-Template）是 AGPL-3.0，自动构建会把它放进发布的站点。
- 酒馆助手（JS-Slash-Runner）是 PolyForm Noncommercial 1.0.0，只许非商业使用和再分发。本仓库的源码里不包含它；自动构建会把它连同它的 LICENSE 一起放进发布的站点。本项目和在线版都是非商业的，如果你要拿去做别的用途，请先去掉它或确认符合其许可。
