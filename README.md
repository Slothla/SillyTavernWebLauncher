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

## 比原版多出来的两点照顾

- **新用户的默认值更宽**：回复长度上限 4096（原版 300），上下文 128000（原版 4095，酒馆会按所选模型自动收窄；预装的酒馆助手默认开着"最大化预设上下文长度"，会把它再开到最大）。原版的 300 会让先思考再回答的模型把额度全花在思考上，正文是空的。只影响第一次打开时的设置和内置的 Default 预设，已经保存过设置的浏览器不会被改。
- **角色卡启动提示**：打开带脚本、楼层界面的大卡时，聊天出现之后还要加载一阵。这期间页面顶部会出现"角色卡启动中…"，安静下来后自动消失；普通卡不会出现。点一下可以提前关掉。

## 跨设备同步（只在 Cloudflare 部署下可用）

站点自带一个很小的云端存储服务（`src/worker.mjs`，随站点一起部署，只应答 `/cloud/*`，数据放在 R2）。身份来自站点前面的 Cloudflare Access 邮箱验证：同一个邮箱在任何设备上登录，看到的是同一份数据；不同邮箱各有各的，互相看不到。GitHub Pages 上没有这个服务，同步自动关闭，其余功能不变。

同步的内容：角色卡（卡数据和图片分开存）、聊天、世界书、预设/主题/快速回复、用户头像、设置。

不同步的内容：API Key。设置里看起来像密钥的字段（反代密码等）上传前清空，取回时填回本机原来的值，而且只填回到名称和地址都没变的那一条。

规则：

- **云端 → 设备**只在页面启动时进行，赶在酒馆读数据之前。运行中发现其他设备有更新只提示刷新，不在酒馆运行时替换数据。
- **设备 → 云端**在每次保存几秒后自动进行。设备完成第一次完整取回之前不上传任何东西，所以新设备的空白设置不会盖掉云端。
- 每次上传都说明自己基于哪个版本。别的设备抢先改过时：聊天两份都留；其他内容以正在使用的设备为准，被覆盖的版本在云端留快照。
- 删除会同步。
- 云端每项最多留 3 份旧版本：每天最多自动留一份，冲突覆盖和删除时必留。界面里还没有恢复入口，接口是 `GET /cloud/h/<项目名>`。
- 上限：单项 64 MiB；每个账号默认 2048 MiB，可用 Worker 变量 `QUOTA_MB` 调整。

开启步骤（站点主人做一次）：

1. 想只放行指定邮箱，先建策略：Zero Trust → Access controls → Policies → Add a policy，Action 选 Allow，Include 的 Selector 选 Emails，填邮箱，保存。
2. Cloudflare 后台 → Workers & Pages → 这个 Worker → **Security** 标签页（在标签栏右侧，要点小箭头才滚得出来）→ Enable access，Scope 选 All traffic，Authentication policy 选上一步的策略，Apply Access。
3. 打开站点，按提示登录。左下角魔棒菜单里的"云同步"会显示状态。显示"还差一步设置"时点开它，把里面给出的 `TEAM_DOMAIN` 和 `POLICY_AUD` 两个值加到 Worker 的 Settings → Runtime variables and secrets（Add variable，不用勾 Secret，点 Add 2 variables and deploy），等半分钟再刷新。`wrangler.jsonc` 里有 `keep_vars`，之后的部署不会冲掉它们。
4. 存储桶不用手动建：`wrangler.jsonc` 里的 R2 绑定没写桶名，第一次部署时 Cloudflare 会自动建一个并一直沿用。

开启登录之前就打开过站点、之后一直没更新过的浏览器，首页可能只显示一行 `stweb: Failed to fetch`：那是旧版本不认识登录跳转。先打开一次 `站点地址/LICENSE` 完成登录，再回首页，它会自己更新。

本地测试（不需要 Cloudflare 账号，用 `wrangler dev` 和一个冒充邮箱验证的小服务）：

```bash
node tests/accessmock.mjs 8041 &
(cd dist && npx wrangler dev --port 8040 --var TEAM_DOMAIN:http://127.0.0.1:8041 --var POLICY_AUD:test-aud) &
python3 tests/synccheck.py http://127.0.0.1:8040 http://127.0.0.1:8041   # 多台"设备"互相同步
# 接口本身的检查要加 --var QUOTA_MB:5 另起一个：python3 tests/cloudapi.py BASE MOCK
```

## 已验证（无头 Chrome，同一套脚本分别跑真服务端和本构建，结果逐项对比）

- 首次启动、新手引导、默认角色和背景。
- 界面导入 V3 JSON 卡；卡内正则弹窗确认后，状态栏正则正常渲染。
- 连接自定义 OpenAI 兼容接口，流式回复；请求确实是浏览器直连（服务商侧看到的来源是本站，带预检）。
- 刷新后角色、聊天、密钥状态都还在。
- 接口级 18 项与真服务端一致：导入、合并属性、表单编辑、导出 PNG 再导入（卡数据、正则、内嵌世界书都在）、删除、聊天列表、预设保存与列出、世界书读写、密钥打码。
- 角色绑定世界书后，关键词触发的条目进入了发给模型的提示词。
- 同一个角色开多段对话：新开一段、在“管理聊天文件”里列出、按内容搜索、切回旧的、改名、导出（原始 JSONL 和纯文本）、把导出的文件再导入、删除。17 项检查在真服务端和本构建上结果一致（`tests/chatlist.py`）。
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
- **聊天导入**只认酒馆自己的 `.jsonl`；Ooba、Agnai、CAI Tools、Kobold Lite、RisuAI 这些别家格式不转换。“管理聊天文件”窗口里的自动备份列表是空的（没有服务端备份）。
- **头像裁剪**被忽略，上传什么存什么。
- **扩展安装/更新**：浏览器里不能 git clone，扩展只能在构建时预置。
- **依赖服务端的功能**全都没有：向量、网页搜索、翻译、TTS 中转、生图中转、Horde、分类器、数据备份、多用户。
- **导出整站数据**还没做，只能逐个导出角色和聊天。没开跨设备同步时，清浏览器数据会全丢；开了同步，云端有一份。
- **跨设备同步**的自动测试跑在本地的 `wrangler dev` 和冒充的邮箱验证上；真实的 Cloudflare Access 和 R2 上只手动走通过一台设备的首次上传（2026-12-25），多设备还没在真实环境里验证。同一个账号两台设备同时改设置、预设或同一张卡时，后保存的一方生效。
- **未在真实网络下验证的**：酒馆助手 iframe 里的 jQuery、Vue 是从 jsDelivr 加载的，测试环境屏蔽了这个域名，所以那部分没验证到；MVU 同理没测。
- 只在 Chromium 上测过。

## 安全

这个构建对卡脚本是完全放开的，和原版酒馆一样。不同的是这里连"服务端"都在同一个网页来源里：

- 卡脚本和扩展读得到本站存的 API Key。**只放限额的小 Key。**
- 不要和存有其他重要数据的站点放在同一个来源；最好连主域名都不同。
- 开了跨设备同步后，卡脚本能以当前登录的身份读写这个账号在云端的那一份（碰不到别的账号）。所以云端要留旧版本，存储桶也不要和别的项目共用。

## 许可证

- SillyTavern 是 AGPL-3.0。本项目是它的衍生作品，同样按 AGPL-3.0 发布；公开部署时要提供对应源码（本仓库加上所用的 SillyTavern 版本号）。
- 提示词模板（ST-Prompt-Template）是 AGPL-3.0，自动构建会把它放进发布的站点。
- 酒馆助手（JS-Slash-Runner）是 PolyForm Noncommercial 1.0.0，只许非商业使用和再分发。本仓库的源码里不包含它；自动构建会把它连同它的 LICENSE 一起放进发布的站点。本项目和在线版都是非商业的，如果你要拿去做别的用途，请先去掉它或确认符合其许可。
