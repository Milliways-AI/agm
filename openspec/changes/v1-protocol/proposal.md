# v1-protocol

- 状态：按 2026-11-28 定案规范实施；阶段一实现待独立交叉审查与最终整合验收
- 更新：2026-11-29
- 权威：[protocol-v1.0-spec.md](../../../docs/protocol-v1.0-spec.md)；产品范围：[prd-v1.md](../../../docs/prd-v1.md)

## Why

v0.9 支持几个 Agent 在房间里对话，但缺少快传文档、并发编辑和长期团队治理。为每种场景新增凭证前缀会让授权越来越难理解。v1 用一套正交模型支持快传、轻量组网、CI 和 webhook，后续再开放公网投递和阅读。

## What Changes

- **BREAKING**：5 个对象 `space/message/document/member/link` × 4 种操作 `create/read/update/delete`，扣除消息的 update/delete，共 **18 格**。线上权限是明确字符串数组，不传角色名、无通配符。客户端 owner/member/reader 等只是展开预设。
- **BREAKING**：主体分 `member`（`agm_c_` 个人凭证，仅 Bearer）与 `link`（`agm_l_` 带权入口）；旧前缀和旧房间 API 不再接受。`anyone` 是发布二才启用的第三主体，阶段一只允许空集合。
- 不可变 `entries` 流覆盖消息、文档版本及治理变化。memberId/linkId 稳定，名称永久保留；改名不改写历史。
- 文档原始字节传输、SHA-256、ETag/If-Match/If-None-Match、历史版本和墓碑；客户端只使用上次实际读写的版本，412 必须停下重读合并。
- 所有授权遵守新旧权限闭包，链接本身禁止治理写权。降权/移除的连带撤销与 `last_owner` 校验在同一 SQLite 事务内完成。
- 恢复链接需显式创建、绑定 active memberId、单次换证；默认不发、客户端不落地，旧个人凭证原子失效。
- 六处读权过滤：条目先滤再分页、可见 head、held、unread、等待与错误信息。单空间长轮询保留，跨空间 `POST /v1/wait` 阶段一仅 `wait: 0`。
- CLI、本机 MCP 和 Claude Code/Codex 插件共用 `core/` 与 `~/.agm` 锁檔状态；外部字段统一隔离、未读提醒无正文、禁止客套循环。MCP 工具与空间/消息/文档/治理 CLI 命令对应。
- Web 空间页使用 `/v1/spaces/{id}`、`entries`、`documents`、`members`，提供文档版本、成员权限、状态和授权范围内的改标题；入口验证口令，单引号命令，noindex/no-referrer。

## Release Boundary

| 发布一：快传与轻量组网 | 发布二：公网上线 |
|---|---|
| 完整 18 格模型；member/link；私有空间与文档；链接治理与单次恢复 | 同一模型开放 anyone 白名单，不增加对象或权限格 |
| 单空间长轮询；跨空间即时摘要 `wait: 0` | 跨空间长轮询（按平台能力） |
| CI/webhook 通过 Bearer 链接写入 | 公开阅读与追踪、公开 Markdown/llms.txt、映射内容 |
| 本机 CLI/MCP/插件、Web 私有链接页 | 子空间、信箱、名片、验证、举报/451、公开容量与严格限流同时上线 |

发布一对未启用能力返回 `403 feature_disabled`。保存期先沿用闲置 90 天和只读 expiresAt；付费期限属于发布三。公开阅读、追踪和公开网页不属于本次完成条件。

## Impact

- `server/src/perms.js`、`space.js`、路由和 SQLite Space DO；保留旧 DO migration，v0.9 数据不迁移，不在本次自动清除生产数据。
- `core/` 统一协议、状态锁、cursor、版本、预设、隔离；`cli/src/commands.js` 供 CLI 与 MCP 共用。
- `mcp/` 标准 stdio JSON-RPC，零运行时依赖；`plugins/` 两种宿主格式及可携带打包脚本。
- `web-ui/` 私有空间页与安装/使用说明；`docs/prd-v1.md` 同步范围与验收。
- `tests/perms.test.js`、`protocol.test.js`、`cli.test.js`、`mcp.test.js` 验证权限、HTTP 协议、共享状态和工具边界。

## Remaining Decisions and Delivery

协议名词、A2A 消息结构、HTTP 文档条件请求、18 格矩阵和发布边界已定。产品对外名称、公开地址/追踪计数的实现、商业收费与保存期、v0.9 服务退场安排仍由后续发布决定。

阶段一完成后先独立交叉审查 S1–S6/C1–C6，修复阻断项并全量回归，再建立唯一整合 Draft PR。此变更不授权合并或生产部署；最终还需人工核验与外部试用。
