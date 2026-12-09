# 拾店

拾店把抖音和小红书的个人收藏、点赞和公开作者作品转成餐厅地图。Chrome 或 Edge 插件同步索引，后端按标题轻筛、取材、识别餐厅并匹配高德 POI。地图支持按来源和城市筛选，门店详情保留原帖关联。iPhone 可通过同一 Wi-Fi 查看结果。

## 无凭据运行

需要 Node.js 22.15 或更高版本。在仓库根目录运行以下命令。

```sh
npm ci
test -f .env || cp .env.example .env
chmod 600 .env
npm test
npm run service -- start
curl -fsS http://localhost:4317/healthz
```

打开 [拾店导入页](http://localhost:4317/#import)，在本机注册账号，点「看试跑样例」。仓库提供 3 条合成作品、20 个合成门店和 1 组候选分店。可以直接预览，也可以导入到本机账号，验证处理记录、来源筛选和调整默认分店。样例与自动化测试无需购买取材或模型额度。

如果 4317 已被占用，把 `.env` 中的 `PORT` 和 `PUBLIC_ORIGIN` 一起改为新的端口。用于替换旧服务前，先确认旧服务与本次要运行的仓库以及数据目录相符。

## 安装插件

1. 登录拾店，在导入页点「下载插件」。也可以在仓库根目录运行 `npm run extension` 生成 `shidian-extension.zip`。打包会读取 `.env` 中的应用地址和取材模式。
2. 解压后，打开 Chrome 的扩展管理页，开启开发者模式并加载解压出的 `shidian-extension` 文件夹。回拾店连接当前账号。
3. 打开抖音或小红书的个人收藏页，或打开作者主页的「作品」或「笔记」标签，点一次拾店插件。采集上限默认 150 条，可在插件「采集设置」修改。
4. 到「处理进度」核对同步条数。使用 Okdata 时，点「开始分析」才会进入后端队列。更新插件文件后，在扩展管理页点「重新加载」，再刷新需要同步的标签页。

## 用自己的账号配置真实链路

以下设置都在后端机器的 `.env` 填写。仓库提供空白的 [配置模板](.env.example)。真实 Key、账户会话、个人收藏、付费回执和媒体归档保存在各自的运行环境。

| 服务 | 开通与配置 |
| --- | --- |
| Okdata 原帖取材 | 登录 Okdata 控制台并创建 API Key，填入 `OKDATA_API_KEY`。在本机设置 `OKDATA_DAILY_MAX_USD`，默认 0。付费验证前用免费 `describe` 核对小红书笔记详情、视频详情、视频文件及抖音作品详情、媒体文件接口。确认单价、服务余额和本次上限后再开始。应用用 Key 直连 Okdata MCP，开发用的 agent 可另行配置自己的 Okdata MCP 客户端。 [Okdata Key](https://okdata.online/docs/authentication/) · [Okdata MCP](https://okdata.online/docs/mcp/) |
| 百炼千问轻筛与识别 | 在阿里云百炼的目标地域开通模型服务并创建标准 API Key，填入 `DASHSCOPE_API_KEY`。北京地域默认地址是 `https://dashscope.aliyuncs.com/compatible-mode/v1`。把 `QWEN_MODEL` 设为账号已经开通且支持当前图像、视频输入的模型，按实际地域修改 `DASHSCOPE_BASE_URL`。本版标准兼容接口要求标准百炼 Key。 [百炼 API Key](https://www.alibabacloud.com/help/zh/model-studio/get-api-key) · [地域地址](https://help.aliyun.com/zh/model-studio/base-url) |
| 高德 POI 搜索和静态底图 | 在高德开放平台完成开发者认证，创建应用并添加「Web 服务」Key，填入 `AMAP_WEB_KEY`。确认该 Key 可访问 POI 搜索和所需地图接口，按账号要求配置配额及访问范围。 [创建高德 Web 服务 Key](https://lbs.amap.com/api/webservice/create-project-and-key) |
| 高德交互底图 | 在同一应用另建「Web 端（JS API）」Key，分别填写 `AMAP_JS_KEY` 与 `AMAP_JS_SECURITY_CODE`，并将实际 Web 域名加入白名单。服务端代理使用安全密钥。可先留空这两项，用静态底图或点位预览验证。 [高德 JS API 2.0](https://lbs.amap.com/api/javascript-api-v2/prerequisites) |

设置 `LIVE_ANALYSIS=1`，再运行 `npm run service -- restart`。先把插件采集上限调为 1–3 条，选择有明确店名的公开作品验证一轮。核对索引、轻筛、取材、千问识别、高德匹配、地图标记及原帖链接，再扩大批次。

可选的本地转写使用 Python、SenseVoice 和归档音轨。只有需要这条补充路径时，安装 `sherpa-onnx==2.0.3`、`numpy==2.0.2`、`imageio-ffmpeg==0.6.0`，并将 `SHIDIAN_ASR_PYTHON` 和 `SHIDIAN_ASR_MODEL` 指向本机解释器及已准备好的模型目录。运行时模型目录需要含 `model.int8.onnx` 和 `tokens.txt`。 [SenseVoice 模型](https://k2-fsa.github.io/sherpa/onnx/sense-voice/pretrained.html)

## 运行和恢复

- `npm run service -- start` 启动后台守护。 `npm run service -- status` 检查状态。 `npm run service -- restart` 平稳重启。 `npm run service -- stop` 停止。前台开发可用 `npm start`。
- 守护进程检查本机服务健康。工作进程退出后会自动重启，释放中断的工作占用，保留上游退避时间、已归档素材和 Okdata 计费记录。查看 `.data/local-server.log` 定位问题。
- Okdata 视频接口降级时，可用原帖正文和封面继续识别。只有画面或口播里的店名可能在这批结果中缺失。原请求扣费待确认时，后台单路核对，重放沿用原幂等键。
- iPhone 查看地图时，在 `.env` 设 `SHIDIAN_MOBILE_HOST=auto`，重启后从桌面地图点「安装到 iPhone」。两台设备使用同一可信 Wi-Fi。地图端会用已有拾店账号登录。

## 继续开发

| 功能 | 入口 |
| --- | --- |
| 网页和手机地图 | [web/app.js](web/app.js)、[web/mobile/](web/mobile/) |
| 插件采集、连接与打包 | [extension/](extension/)、[scripts/pack-extension.mjs](scripts/pack-extension.mjs) |
| API、账户和 SQLite | [server.mjs](server.mjs)、[db.mjs](db.mjs) |
| 千问轻筛、Okdata 取材、识别和匹配 | [food-screening.mjs](food-screening.mjs)、[okdata.mjs](okdata.mjs)、[browser-media.mjs](browser-media.mjs)、[pipeline.mjs](pipeline.mjs)、[match.mjs](match.mjs)、[poi-agent.mjs](poi-agent.mjs) |
| 守护与回归 | [scripts/local-service.mjs](scripts/local-service.mjs)、[test/app.test.mjs](test/app.test.mjs) |

交给另一位 agent 时可直接使用 [AGENT-HANDOFF.md](AGENT-HANDOFF.md)。修改前先读 [AGENTS.md](AGENTS.md)，改动后运行 `npm test` 和受影响入口的实际验证。
