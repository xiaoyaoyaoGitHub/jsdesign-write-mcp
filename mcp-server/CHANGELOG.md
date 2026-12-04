# Changelog

本文件记录 [`jsdesign-mcp-server`](https://www.npmjs.com/package/jsdesign-mcp-server) 的版本变更。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [2.2.2] - 2026-12-04

> 主题：多文档不再「漂移」。2.2.1 省略 `clientId` 时取的是「第一个在线文档」，
> 一旦同时打开多个文档，在线顺序变化就会让调用落到别的文档上，存在改错文件的风险。
> 现在改为按**文档身份**锁定默认文档。

### Added

- **默认文档锁定**：daemon 记住上一次成功操作过的文档（`jsDesign.root.id`），
  之后省略 `clientId` 始终落到它，新开文档不会抢走默认
- **重连自动认回**：默认文档的插件重连后 `clientId` 会变，服务端按 `documentId`
  重新匹配，无需调用方感知；实测换 id 后仍准确认回，不误切
- **多文档切换语义**：显式传某个文档的 `clientId` 即把它设为新默认文档，之后继续省略即可
- `get_connection_status` 新增 `defaultDocument` 字段，`clients[].isDefault` 标出当前默认文档
- 原默认文档离线时返回 `_defaultDocumentSwitched`（`from` / `to` / `note`），明确告知已切换
- 插件握手上报 `documentId`（`jsDesign.root.id`），`code.js` / `ui.html` 同步

### Changed

- 默认文档不在线时先等 3s 再判定离线（覆盖插件首次退避重连的 2s），避免把「正在重连」误判成「已关闭」
- 默认文档尽量持久化到临时目录，daemon 重启后仍能恢复；受限环境下写入失败会在会话内继续生效并只提示一次
- `clientId` 参数说明、`skills/jsdesign/SKILL.md` 同步为「省略即用默认文档，显式传入即切换」

## [2.2.1] - 2026-12-03

> 主题：`clientId` 不可缓存。它是插件 WebSocket **连接级**临时 id，插件重连即变；
> 2.2.0 把它设为必填并教 Agent 复用，导致「连接正常却一直报 clientId 找不到」的死循环。

### Fixed

- **`clientId` 失效不再直接报错**：新增 `resolvePlugin()`，当传入的 id 已失效、而当前恰好只有一个文档在线时自动回落，并在返回结果里附 `_clientIdFallback`（`requested` / `used` / `note`），把「你的 id 过期了」明确告知 Agent，切断反复复用旧 id 的循环
- **多文档场景报错可行动**：id 失效且存在多个在线文档时，错误信息直接列出所有 `clientId + documentName / pageName`，不再让调用方去猜
- **插件断连时在途请求快速失败**：daemon 侧为 `pending` 记录归属连接，socket 关闭即 reject 对应请求，不再干等 120–180s 超时（插件抖动时这是长导出的隐性杀手）
- **MCP 进程断线自愈**：`AgentClient` 增加惰性重连（`ensureConnected()`），daemon 因空闲 15 分钟退出后，下一次工具调用会自动重连；daemon 不存在时自动拉起，无需重开会话
- **插件重连风暴**：`ui.html` 改为指数退避（2s → 4s → 8s → 16s → 30s 封顶），只有连接稳定存活 5s 以上才重置退避；新增 3s 握手看门狗（连上但收不到 server hello 视为半死连接，主动重连）；面板重新可见时立即恢复；`pagehide` 时正常关闭，避免 daemon 侧留下僵尸连接

### Changed

- `clientId` 从**必填**改回**可选**（`export_assets`、`get_design_tokens`、`get_node_css`、`create_*`、`delete_node` 等 8 个工具）：单文档场景直接省略，由服务端自动选中当前文档。这是对 2.2.0 那次改动的事实修正 —— 强制必填反而诱导调用方缓存一个活不过几秒的 id
- `get_connection_status` 的 `hint`、`skills/jsdesign/SKILL.md`、`STORE_LISTING.md` 同步改为「`clientId` 一律省略，禁止跨调用缓存」
- 版本号统一为 `2.2.1`：根 `package.json`、`mcp-server/package.json`、MCP 自报版本、插件面板展示

## [2.2.0] - 2026-11-05

### Added

- 新增 `delete_node` 工具：按 `nodeId`（单个 / 数组）、`name`（单个 / 数组）删除节点，或 `allTopLevel=true` 清空当前页顶层节点；插件侧同步实现 `delete_node` RPC
- 插件：节点属性支持 `effects`（投影 / 内阴影 / 模糊），带类型白名单与容错，单个 effect 解析失败不再中断整棵节点树
- 插件：`fills` 归一化，兼容 `#rrggbb` / `#rrggbbaa` / `rgba(r,g,b,a)` / `{r,g,b}` / `{color}` / `{rgb}` 及它们组成的数组
- 插件：文字节点字体加载增加兜底（失败时回退 `Inter Regular`），填充统一交由 `applyNodeProps` 处理
- 插件：`strokes`、文字 `color` 与 effect 颜色统一支持 `#hex` / `#rrggbbaa` / `rgba(...)` / `{r,g,b}` / `{color}` / `{rgb}`，alpha 不再被丢弃

### Fixed

- 修复 `fills` 传裸对象（如 `{r,g,b}`）时被静默忽略、以及 `{rgb}` / `{color}` 形态被当成纯黑的问题
- 修复 `clamp01` 对越界值（>255、NaN）不夹紧导致写入非法颜色通道的问题
- 修复 `delete_node` 缺参数时静默空转、按 `name` 会跨页删除、以及可能误删页面 / 根节点的问题
- 修复传过期 `clientId` 时错误文案误报「插件未连接」的问题

### Changed

- `export_assets`、`get_design_tokens`、`get_node_css`、`create_frame`、`create_rectangle`、`create_text`、`create_from_json`、`delete_node` 的 `clientId` 改为**必填**（空串会被拒绝），工具描述要求先调 `get_connection_status` 并向用户确认目标文档，避免写错文档
- 版本号统一为 `2.2.0`：根 `package.json`、`mcp-server/package.json`、`manifest.version`、MCP 自报版本、插件面板展示
- **分发形态**：根 `package.json` 增加 `bin`（`gy_jsdesign_mcp_bridge`，另带 `jsdesign-write-mcp` 别名供 `npx github:` 解析）与运行时依赖，`mcp-server/dist/` 改为入库；因此 `npx github:xiaoyaoyaoGitHub/jsdesign-write-mcp` 免编译即可运行
- 移除仓库内的 `mcp-server/.npmrc`（其 `_authToken=${NPM_TOKEN}` 会让没有该变量的机器 `npm install` 直接失败）；`publish.mjs` 改为把 token 作为命令行配置项传给 npm
- 运行时依赖钉死为 `@modelcontextprotocol/sdk@1.29.0`、`ws@8.21.1`、`zod@3.25.76`（与本仓库 lockfile 一致），避免 `^` 漂移
- 仓库元数据指向 fork 仓库，补充 `LICENSE`（MIT，保留原作者版权）

## [2.0.0] - 2026-08-07

### Changed

- 主版本号统一为 `2.0.0`：`jsdesign-mcp-server`、根 `package.json`、插件 `manifest.version` / `manifest.api`、MCP 自报版本
- 插件面板展示 `v2.0.0`
- 文档安装命令改为 `npm i -g jsdesign-mcp-server@2.0.0`

### Notes

- 包含 `0.2.x` 的 daemon 架构与空闲自动退出（`JSDESIGN_MCP_IDLE_MS`，默认 15 分钟）

## [0.2.1] - 2026-08-07

### Added

- Daemon 在 **没有任何 WebSocket 客户端**（Cursor MCP agent 与即时设计插件均断开）持续 **15 分钟**后自动退出，减少孤儿进程与端口占用困惑
- 环境变量 `JSDESIGN_MCP_IDLE_MS`：覆盖空闲时长（毫秒）；设为 `0` 可禁用自动退出

### Changed

- 文档说明由「永久常驻」调整为「有连接时保活，全部断开后空闲退出；下次启用 MCP 会再自动拉起」

## [0.2.0] - 2026-08-07

### Added

- 独立常驻 WebSocket daemon（默认 `ws://127.0.0.1:3847`），与 Cursor MCP stdio 进程分离
- MCP 进程作为 agent 接入 daemon；daemon 未运行时自动 detached 拉起
- Agent RPC（`list_clients` 等）与 `JSDESIGN_MCP_PORT` 端口配置
- 参考 Skill（`skills/jsdesign`）与端到端使用文档
- 本地 `.npm-token` 发布脚本（`npm run release`）

### Changed

- Bridge 支持 `plugin` / `agent` 双角色连接

## [0.1.0] - 2026-08-06

### Added

- 初版即时设计 MCP Bridge：插件 WebSocket ↔ MCP 工具
- 导出工具：`export_selection` / `export_node` / `export_page` / `export_assets` 等
- `get_connection_status`、`get_document_info`、`list_pages`、`list_top_frames`、`get_design_tokens`、`get_node_css`
