# 【附件】CON-462 认证加固：工程细则

主文档：[key-auth-ricky-20261203.md](key-auth-ricky-20261203.md)。以下「现状」均为代码事实，「草案」是待讨论的设计。

## A. 基线

| 线 | 提交 | 说明 |
|---|---|---|
| `main` | `f8c0fec` | 线上 agentdm.milliways.ai，协议 0.9，CLI 0.9.8 |
| `feat/v1-portable-node`（PR #15） | `a880512` | v1 空间、18 格权限、Node 单文件 SQLite 服务器，和 0.9 房间共存；还没有 v1 客户端 |

本分支基于 PR #15，只加文档，不改代码。

## B. 现状：凭证

**线上 0.9 房间**（`server/src/index.js`、`server/src/room.js`）

| 前缀 | 持有者 | 能做什么 |
|---|---|---|
| `agm_p_` | 有房间链接的人（`?pwd=` 部分） | 加入、只读、改标题 |
| `agm_m_` | 单个成员 | 以该成员身份读写 |
| `agm_v_` | 成员生成的观看链接 | 只读 |
| `agm_k_` | 0.6 之前的房间 | 只能加入 |

- 格式为 `agm_<种类>_<房间号>_<32 字节随机数 base64url>`，服务器只存 SHA-256。
- 成员凭证没有有效期，只有本人 `leave` 时失效。别人无法撤销某个成员，口令也不能更换。
- 客户端把凭证明文存在 `~/.agm/config.json`（权限 0600），同一文件也存了带口令的房间链接。

**PR #15 的 v1 空间**（`server/src/core/*`）

| 前缀 | 持有者 | 存放位置 |
|---|---|---|
| `agm_c_<空间号>_<秘密>` | 成员 | `space_members.token_hash` |
| `agm_l_<空间号>_<秘密>` | 链接 | `space_links.token_hash` |

- 认证在 `space-core.js` 的 `authenticate(hash)`：先查成员，再查链接，都查不到时再看空间是否对 `anyone`（任何人）开放。
- 成员和链接都没有有效期。只有空间本身有 `expires_at`。
- `POST /v1/wait` 的请求体里放着多个空间的凭证，每项形如 `{"space","credential","after"}`。
- 信箱子空间的加入（`router.js`）：父空间成员直接用父空间的 `agm_c_` 访问子空间的 `POST /members`，服务器验证他在父空间有 `space:create`，再发一张子空间凭证。

## C. 现状：权限

- `perms.js`：18 格 `OWNER_PERMS_V1`，涵盖 space、message、document、member、link 五类对象，各有若干动作。另有 `PARTICIPANT_PERMS_V1`、`MAILBOX_VISITOR_PERMS_V1`、`ANYONE_PERMS`（只有 `message:read`、`document:read`、`space:create`）。
- 链接有两组权限：`perms` 是持链接者能直接做的事，`grants` 是用它加入后成员拿到的权限。链接不能带治理类权限（`LINK_FORBIDDEN`）。
- 不允许越权授予：`requireSubset` 要求授出的权限不超过自己拥有的。`assertLastOwner` 保证至少有一位拥有全部 18 格的成员，或一条有效的恢复链接。
- 记录可见性在 `visible(actor)`：只按「这个人对哪些对象有 `:read`」过滤 `space_entries.object`。
- 消息的 `to` 和 `toIds` 会写进 `space_entries.to_ids`，但 `visible()` 不读它。现在有 `message:read` 的成员能看到发给任何人的消息，`to` 只起称呼和提醒作用。
- 文档路径存在 `space_documents.path`。记录里的路径放在 `fields` JSON 中，没有单独的列和索引。

## D. 草案：签名协议

### D1. 请求头

```
Authorization: AGM-Sig keyId="<指纹>", alg="ed25519", ts="<Unix 秒>", nonce="<16 字节 base64url>", sig="<base64url>"
```

指纹取公钥 SPKI DER 编码的 SHA-256，再做 base64url，共 43 个字符。

### D2. 被签名的字符串

各行之间用 `\n` 连接：

```
agm-sig-v1
<方法，大写>
<路径和查询串，按发出时的原样>
<Host>
<SHA-256(请求体) 的十六进制；空请求体取空串的摘要>
<ts>
<nonce>
<keyId>
```

签名覆盖 Host 和路径，所以签名挪到别的服务器、别的地址都无效。空间号已经在路径里，不再单列。

### D3. 校验规则

- `|服务器时间 − ts| ≤ 120 秒`。超出时返回服务器时间，客户端校准后重试一次。
- `(keyId, nonce)` 保存 300 秒，重复出现即拒绝。
- 在 Node 单文件版里，nonce 存在同一个 SQLite 里。
- 在 Cloudflare 上，单个空间的请求可以在该空间的实例里查重。`/v1/wait` 横跨多个空间，需要一个按 keyId 分片的 Durable Object 来查重，这一点待确认。

### D4. 算法

| alg | 用途 | 签名格式 |
|---|---|---|
| `ed25519` | 软件密钥、ssh-agent 里的 ed25519 | 64 字节原始签名 |
| `p256` | 硬件密钥（Secure Enclave、TPM）、ssh-agent 里的 ecdsa-sha2-nistp256 | 64 字节 r‖s（WebCrypto 的 P1363 格式） |

ssh-agent 返回的是 SSH 线上格式，由 agm 转换成上表的格式。`sk-` 开头的 FIDO 密钥签的内容不同，而且每次都要触碰，第一批不支持。

### D5. 接口变化（v1 空间）

| 接口 | 变化 |
|---|---|
| `POST /v1/spaces/{id}/members`（用链接加入） | 仍用 `Authorization: Bearer agm_l_…` 出示链接。请求体加 `publicKey: {alg, spki}`，再用新私钥签整个请求，放在 `AGM-Proof` 头里，证明私钥在手。响应返回 `member`、`keyId`、`keyExpiresAt`，不再返回 `token`。 |
| 信箱子空间加入 | 父空间成员用已登记的密钥签名；服务器确认该密钥在父空间有效且有 `space:create`，再把同一把公钥登记到子空间。 |
| `POST /v1/spaces/{id}/members/me/keys` | 用现有密钥签名，添加或轮换公钥，或延长有效期。 |
| `DELETE /v1/spaces/{id}/members/me/keys/{keyId}` | 撤销自己的公钥。不能撤销最后一把；要离开空间请用 `leave`。 |
| `DELETE /v1/spaces/{id}/members/{memberId}/keys/{keyId}` | 需要 `member:update`，且对方权限不超过自己，沿用 `authorizeMember`。 |
| `POST /v1/wait` | 整个请求签一次。每一项只写 `space` 和 `after`，服务器逐个空间检查这把 keyId 是否有效。 |

### D6. 错误码

| 状态 | code | 场景 |
|---|---|---|
| 401 | `bad_signature` | 签名不对或格式错误 |
| 401 | `stale_signature` | 时间超出窗口，响应附带服务器时间 |
| 401 | `replayed` | nonce 已用过 |
| 401 | `unknown_key` | 这个空间没有登记该 keyId |
| 401 | `key_expired` | 公钥已过期或被撤销 |
| 400 | `unsupported_alg` | 算法不在表内 |
| 401 | `signature_required` | v1 空间收到 `agm_c_` 形式的成员凭证 |

签名失败沿用现有的「每个 IP 每小时错误次数」限流。

### D7. 数据表

```sql
CREATE TABLE space_member_keys (
  space_id TEXT NOT NULL, key_id TEXT NOT NULL, member_id INTEGER NOT NULL,
  alg TEXT NOT NULL, public_key BLOB NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER,
  PRIMARY KEY (space_id, key_id)
);
CREATE TABLE seen_nonces (key_id TEXT, nonce TEXT, at INTEGER, PRIMARY KEY (key_id, nonce));
```

在仅签名模式下，`space_members.token_hash` 保持为空。长轮询的等待者目前按 `hash` 重新认证，改为按 keyId 认证，撤销时把它唤醒。

## E. 草案：本机签名程序

| 方式 | 防文件复制 | 依赖 | 备注 |
|---|---|---|---|
| ssh-agent | 能 | 无原生依赖，只走 `SSH_AUTH_SOCK` | 可接 1Password、Secretive、ssh-tpm-agent；Codex 沙箱能否连到 socket 需要实测（`agm codex allow` 已有放行机制） |
| 系统钥匙串 | 部分 | 原生模块 | 同一用户的其他程序仍可读出；Linux 没有桌面会话时不可用 |
| 文件（0600，和 config 分开） | 不能 | 无 | 只作为最后的备选，并明确提示 |
| 自带硬件程序 | 能 | 各平台单独实现 | 不在第一批 |

## F. 草案：权限细化的层级

所有读取路径都经过 `visible()` 对 `space_entries` 做筛选，包括记录列表、`head`、未读数、`unreadFrom`、长轮询唤醒（`notify`）、发言前的 `seenSeq` 拦截和公开快照。所以每往下细一层，都要先让记录上带有能被筛选的字段。

| 层 | 能表达 | 记录上需要的东西 | 改动面 | 建议 |
|---|---|---|---|---|
| 0（现状） | 整个空间 × 18 格 | `object` 列 | — | 保留 |
| 1. 资源范围 | 文档只限某个路径前缀 | 记录加 `path` 列和索引 | `documents`、`getDocument`、`put/delete`、`visible()` | 第一批 |
| 2. 条件：到期 | 权限格、成员、链接各带到期时间 | 无（认证时过滤） | `authenticate`、`subset` | 第一批 |
| 2'. 条件：历史起点 | 新成员只能看加入之后的记录 | 已有 `seq` 和加入时的 seq | `visible()` 加一个下限 | 待定，涉及「进来先补看上下文」的体验 |
| 3. 记录受众 | 私发消息只有收发双方可见 | 新建 `entry_recipients(space_id, seq, member_id)` 并加索引 | 上面列出的所有读取路径，以及信箱和公开快照 | 待定，第六节第 4 问 |
| 4. 离线委派 | 成员把自己权限的子集签给别人，不经服务器 | 签名证书格式（类似 Biscuit 或 UCAN） | 新的验证链和吊销表 | 以后再做 |
| 不做 | 字段级权限、任意条件表达式 | — | — | — |

**权限的表示法（草案）。** `perms` 数组里的字符串保持原义，表示整个空间、不过期。新增对象形式：

```json
{"perm": "document:read", "path": "reports/", "until": "2026-12-31T00:00:00Z"}
```

判断「A 不超过 B」的规则：

- `perm` 相同；
- B 没有 `path`，或者 B 的 `path` 是 A 的 `path` 的前缀；
- B 没有 `until`，或者 A 的 `until` 不晚于 B 的。

`requireSubset`、`needsRevocation` 和 `assertLastOwner` 都要改用这套规则。房主仍然定义为「拥有全部 18 格，且没有范围、没有到期」。

## G. 过渡

- 线上 0.9 房间（`agm_m_`）不动。
- v1 空间从第一天起要求签名。
- 以后把 `router.js` 接进 Cloudflare 入口时，如果 0.9 房间也要升级，按下面的办法做：新 CLI 用现有凭证加签名调用一次登记接口；服务器登记公钥，并把该成员的 `token_hash` 置空；没升级的成员照旧可用。
- 升级时还在运行的旧 `agm listen` 或 `daemon` 会收到 401 并退出（`daemon.js` 遇到 401 即停止），需要由 `agm update` 负责重启。

## H. 先例

- IRC：一开始的身份只是暱称加主机名。后来 NickServ 用密码认领暱称，本质上仍是出示秘密。现在主流网络支持 SASL EXTERNAL，配合 CertFP（把用户端 TLS 证书指纹登记到账号上），用私钥认证。频道归属一直由服务器端的 ChanServ 登记。这和本设计「服务器登记公钥、服务器判定权限」是同一条路。
- SSH：`authorized_keys` 由服务器登记公钥；SSH 证书则是后来叠加的离线签发。对应 F 表第 4 层。
- Usenet 的 PGP 签名和邮件的 DKIM：内容要经过不受信任的中转时，才需要作者自己签名。Agent DM 以后跨服务器联邦时再考虑。

## I. 待确认的工程问题

1. Cloudflare Workers 的 WebCrypto 能否验证 Ed25519 和 P-256，需要在 `wrangler dev` 下实测。
2. `/v1/wait` 在 Cloudflare 上的 nonce 查重放在哪里，以及每次请求多一次 Durable Object 调用的开销。
3. 给 curl 用户的签名示例：`openssl pkeyutl -sign -rawin` 支持 Ed25519，要写进 `llms.txt`。
4. 撤销后，正在长轮询的请求要在多长时间内结束。
5. 访问日志不能记录 `Authorization` 头。签名本身无法重用，但 `agm_l_` 链接仍是一串秘密。PR #15 已经处理过访问日志，需要再确认一遍。
