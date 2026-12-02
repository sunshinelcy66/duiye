# 对页

面向成年大学生情侣的争吵后书写、换位理解与同版确认工具。虚构演示不依赖账号或密钥；真实双人房使用 Qoder Sites Function、私有数据库和服务端 AI。公共投稿与真实点评默认关闭。

公网地址：https://duiye-talk-2593sohww3z.qoder.zone  
公网独处路径：https://duiye-talk-2593sohww3z.qoder.zone/#/solo  
公网故事演示：https://duiye-talk-2593sohww3z.qoder.zone/#/demo

> 双路径版本已发布；真实 AI 保持启用，公共投稿和真实点评仍关闭。

## 本地运行

要求 Node.js `^22.13.0 || >=24.0.0`。

```sh
npm ci
cp .env.example .env
npm run dev:backend
```

另开终端：

```sh
npm run dev
```

打开终端打印的 Vite 地址。默认开发后端为 `127.0.0.1:8001`，开发前端为 `127.0.0.1:5173`；已构建预览通常使用 `4174`。本地后端使用内存存储，进程重启会丢失房间，只用于开发与虚构数据验收。`dev/backend-server.mjs` 中的固定加密密钥仅限本地，不得用于生产。

`/solo` 是无需写字、房间或邀请的独自阅读路径，可随时翻页或结束。`/demo` 是完整六步虚构示例，不调用真实房间或社区。`/room` 创建真实测试房；用两个独立浏览器会话或 Cookie jar 加入。开发服务器可用 `x-dev-user-id` 模拟审核员，生产 Function 不读取该请求头。

## 配置

复制 `.env.example` 后填写：

- `APP_ENCRYPTION_KEY`：32 字节密钥，Base64 或 64 位十六进制。可用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"` 生成。生产必须配置；遗失后旧加密记录无法解密。
- `QWEN_API_KEY`：通义千问兼容 API 密钥。未配置时真实房安全失败，可继续手写卡，不会返回预制 AI 结果。
- `QWEN_BASE_URL`、`QWEN_MODEL`：服务端模型地址与模型名。
- `QWEN_ALLOW_CUSTOM_ENDPOINT=true`：仅信任的自建兼容端点需要显式开启。
- `MODEL_TIMEOUT_MS`、`MODEL_ROOM_DAILY_LIMIT`、`MODEL_SITE_DAILY_BUDGET`、`MODEL_MAX_CONCURRENCY`：超时和调用上限。
- `REAL_PUBLICATIONS_ENABLED`、`REAL_COMMENTS_ENABLED`：保持 `false`，直到身份、审核人员、投诉申诉、告知和法务条件全部满足。
- `MODERATOR_USER_IDS`：逗号分隔的 Qoder 用户 ID；只授予审核队列访问权，不授予查看私稿的权限。

`.env` 和密钥不得提交、放入 `dist` 或发送到前端。生产 Secret 在 Qoder Sites 的站点设置专用输入框中填写，名称与 `.env.example` 一致。

## 验收与构建

```sh
npm run check
npm run preview
MODERATOR_USER_IDS=moderator npm run smoke:http
```

`npm run check` 执行 TypeScript/Vite 构建、自动化测试和虚构数据隔离检查。HTTP 冒烟脚本默认连接 `http://127.0.0.1:4174`，可用 `SMOKE_BASE_URL` 覆盖；它验证双 Cookie 隔离、手写无 AI、双签、换座回改、同版约定、审核队列、排练投稿和撤回隐藏。生产站点不能使用脚本中的开发身份头。

## 视觉验收截图

2026-11-30 使用真实 Chrome 在 1440×900 与 390×844 下验证：无横向溢出，B 页翻开展示正常，故事与双人房分享预览均可打开。首页书封开场、默认静音配乐、离开封面停播和手动减少动效也已通过真实浏览器检查。

- [桌面首页](artifacts/visual-refresh/home-desktop.png)
- [手机首页](artifacts/visual-refresh/home-mobile.png)
- [桌面故事翻页](artifacts/visual-refresh/demo-flip-desktop.png)
- [桌面原句与推测分层](artifacts/visual-refresh/demo-private-lens-desktop.png)
- [桌面故事分享预览](artifacts/visual-refresh/demo-share-desktop.png)
- [手机故事翻页](artifacts/visual-refresh/demo-flip-mobile.png)
- [桌面双人写作页](artifacts/visual-refresh/room-writing-desktop.png)
- [手机双人写作页](artifacts/visual-refresh/room-writing-mobile.png)
- [桌面双人分享预览](artifacts/visual-refresh/room-share-desktop.png)

双路径本地审核：

- [桌面独处开场](artifacts/visual-refresh/solo-opening-desktop.png)
- [桌面独处另一视角](artifacts/visual-refresh/solo-angle-desktop.png)
- [桌面独处结束](artifacts/visual-refresh/solo-end-desktop.png)
- [手机独处开场](artifacts/visual-refresh/solo-opening-mobile.png)
- [双路径验收报告](artifacts/visual-refresh/report-dual-path.json)
- [双人确认演示视频（13 秒）](artifacts/visual-refresh/duiye-double-confirm-demo.mp4)
- [双人确认视频结尾预览](artifacts/visual-refresh/duiye-double-confirm-preview.png)

浏览器检查原始结果见 [visual-refresh/report.json](artifacts/visual-refresh/report.json)，额外尺寸、减少动态效果与键盘对话框检查见 [report-extra.json](artifacts/visual-refresh/report-extra.json)，本轮三处交互修正复查见 [report-refinements.json](artifacts/visual-refresh/report-refinements.json)，声画与配乐控制检查见 [report-audio-motion.json](artifacts/visual-refresh/report-audio-motion.json)。

Function 的 Deno 检查：

```sh
deno check functions/index.ts
```

本机未安装 Deno 时，该检查保持待办；本地 Node 测试执行同一业务模块，但不替代托管运行验证。

## Qoder Sites 部署

1. 运行 `npm run check`，确认 `dist/index.html` 存在且不含密钥、源映射或真实用户数据。
2. 新站在当前项目通过 Sites 工具创建静态初始化草稿，保留初始化草稿不发布。
3. 在站点设置启用数据库和 Function，数据库访问模型必须为 `function_backend`。
4. 读取数据库 schema，使用 `schema.sql` 创建迁移计划；检查表、两个索引和平台生成的 Function 私有策略后应用，刷新并核对 schema。
5. 在站点设置中输入 `APP_ENCRYPTION_KEY`。需要真实 AI 时再输入 `QWEN_API_KEY` 等模型配置。公共写入开关保持关闭。
6. 用 `prepare_site` 打包 `dist` 与 `functions`，声明 `databaseAccess: "read_write"`、最新 `schemaRef`、`spa: true` 和 Secret 名称。Function 更新不能省略 `functionDirectory`。
7. 检查草稿无阻塞后发布，确认 `published: true`，再验证静态页面、Function 健康检查、真实双会话和撤回流程。
8. 如需回滚，保留现有站点身份并发布上一份已验证源码生成的新草稿；不要删除数据库或复用已发布的 action。数据库结构变更采用先扩展、后收缩，不在回滚时自动撤销已应用迁移。

数据库迁移只创建 `app.records` 与两个索引。浏览器不持有数据库凭据；业务权限、席位判断、版本 fencing 和加密均由 Function 执行。

## 边界与当前限制

- 原稿只存在当前页面内存，不写入浏览器持久存储；刷新可能丢失未提交草稿。
- 分享卡草稿与删除校正按本人席位和当前稿件版本加密保存，刷新后可恢复；新稿件不会继承旧删除决定，双方签封前对方不可见。
- 私稿与分析在 24 小时后停止投影，房间在 7 天后到期；物理清理依赖删除队列实际完成。
- 没有 `QWEN_API_KEY` 时，AI 质量和延迟未实测；失败不返回虚构样例。
- 公共社区、真实评论和公开访问尚未启用。
- 完整验收状态及证据见 `实测结果.md`。
