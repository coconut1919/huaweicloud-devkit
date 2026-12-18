# 沙箱功能重构方案设计

> 状态：草案（待评审）  
> 日期：2026-11-24  
> 关联需求：`docs/sandbox-refactor-requirements.md`  
> 范围：huaweicloud-devkit V1 `dev` 分支、hdkitservice、DevBox 资源池  
> 说明：本文是设计文档，不含代码改动。上一版 `devkit-sandbox-gateway`、E2B facade、proxy、wildcard 全部丢弃，不从旧代码起步。

## 1. 结论摘要

- 业务层放在 hdkitservice（Java）：认证、发 key、租户、配额、生命周期、DevBox 控制面适配、归属校验、回收任务。
- devkit（Node）只做工具面与数据面：connect 换 key，exec/files/PTY 用 hdkitservice 下发的单沙箱连接凭证直连 DevBox EnvD。
- 平台 DevBox API Key 只在 hdkitservice，不下发；devkit 永远拿不到平台 key。
- 租户 = `principal_id`（IAM 用户 ID）；`account_id` 只作 domain 审计/统计，不用于隔离。
- 每个 tenant 1 台 ephemeral 沙箱；不设 domain 硬配额；全局受平台池容量限制。
- 不做 E2B 兼容、不做自有域名/wildcard/TLS/反代、不做 EnvD 代理；预览直接用 DevBox 应用端口 URL。
- `exec_with_session` 用 PTY 保 shell 状态；`exec_one_shot` 用一次性命令。
- 默认 legacy，`HW_SANDBOX_BACKEND=devbox` 灰度；可随时切回。

## 2. 设计原则

1. **职责单一**：hdkitservice 管业务与控制面，devkit 管工具与数据面，DevBox 管运行时与端口入口。
2. **凭证不越界**：平台 key 只在 hdkitservice；用户 AK/SK 只用于认证；sandbox key 与 EnvD token 只给单沙箱。
3. **不信任客户端**：所有生命周期操作按 tenant 校验归属；跨租户统一 404。
4. **不做中间态**：不先复用 AI Shell、不先做 E2B facade；直接做最终形态。
5. **可回退**：默认 legacy，DevBox 通过开关灰度；旧路径不改。
6. **实测优先**：平台契约、EnvD 行为、pause/resume 以实测为准；文档中的字段名需在实现前用 P0 探针确认。

## 3. 总体架构

```text
┌──────────────────────────┐
│ devkit (Node)            │
│  tools / skill           │
│  ├─ backend provider     │
│  ├─ hdkitservice client  │
│  └─ envd client          │
└──────────┬───────────────┘
           │ 1) connect(AK/SK) / shutdown / kill / refresh
           │    + X-Sandbox-Key
           ▼
┌──────────────────────────┐
│ hdkitservice (Java)      │
│  ├─ STS 身份解析          │
│  ├─ tenant / key / quota │
│  ├─ DevBox 控制面适配     │
│  ├─ 归属校验 / 审计       │
│  └─ 回收 / 对账任务       │
└──────────┬───────────────┘
           │ 2) 平台 key（X-API-Key）
           ▼
┌──────────────────────────┐
│ DevBox 资源池             │
│  ├─ Manager API          │
│  ├─ EnvD（命令/文件/PTY） │
│  └─ 应用端口 tunnel       │
└──────────┬───────────────┘
           │ 3) envdUrl + connectToken + envdAccessToken
           ▼
┌──────────────────────────┐
│ devkit envd client       │
│  exec / files / PTY      │
│  preview URL（端口 URL） │
└──────────────────────────┘
```

关键点：控制面走 hdkitservice，数据面走 DevBox EnvD；两者之间只有单沙箱连接凭证，没有平台 key。

## 4. 组件职责

| 组件         | 职责                                                                                                   | 不做什么                                          |
| ------------ | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| devkit       | 工具名与 skill；connect/shutdown/kill/refresh 调 hdkitservice；exec/files/PTY 直连 EnvD；预览 URL 拼接 | 不持有平台 key；不实现 key/租户/配额；不代理 EnvD |
| hdkitservice | STS 身份解析、发 key、租户表、配额、DevBox 控制面、归属校验、审计、回收/对账                           | 不转发命令/文件/PTY 数据流；不暴露平台 key        |
| DevBox       | 创建/查询/暂停/恢复/删除沙箱；EnvD；应用端口 tunnel                                                    | 不做租户隔离；不校验用户身份                      |
| 平台侧       | 提供资源池、平台 key、专属 namespace、模板、容量                                                       | 不实现我们的业务层                                |

## 5. 身份与租户

### 5.1 身份解析

`POST /connect` 时 hdkitservice 用用户 AK/SK（可选 security token）调 STS：

```http
GET https://sts.cn-north-4.myhuaweicloud.com/
Authorization: SDK-HMAC-SHA256 ...
X-Sdk-Date: ...
```

响应：

```json
{
  "account_id": "<主账号/domain ID>",
  "principal_id": "<IAM 用户 ID>",
  "principal_urn": "iam::<account_id>:user:<user_name>"
}
```

规则：

- `tenant_id = principal_id`。
- `domain_id = account_id`，只存审计/统计。
- `principal_urn` 只接受 `:user:`；其他类型（agency 等）返回 `HDKIT_UNSUPPORTED_PRINCIPAL`。
- 主账号 AK/SK 也会返回 user 类型 principal，拥有独立 `principal_id`。
- STS 端点默认 `cn-north-4`；网络/5xx 可回退 `ap-southeast-3` 或全局端点；401/403 不跨端点重试。

### 5.2 租户模型

| 字段             | 来源           | 用途                             |
| ---------------- | -------------- | -------------------------------- |
| `tenant_id`      | `principal_id` | key 绑定、沙箱归属、每用户配额   |
| `domain_id`      | `account_id`   | 审计、统计、后续分组；不做硬配额 |
| `principal_urn`  | STS            | 展示/审计                        |
| `principal_type` | 从 URN 解析    | `user` / 其他（v1 拒绝）         |

### 5.3 key 模型

- 格式：`sbx_` + 32 字节随机（base64url），只在签发响应中出现一次。
- 存储：只存 SHA-256 hash；记录 `key_id`、`tenant_id`、`created_at`、`expires_at`、`revoked_at`、`last_used_at`。
- TTL：默认 7 天，可配置。
- 复用：connect 可带 `X-Sandbox-Key`；有效且 tenant 匹配则复用，否则签发新 key。
- 上限：每 tenant 最多 5 个有效 key；超过时吊销最旧的。
- 吊销：管理端点 `POST /sandbox/keys/revoke`（内部管理 token 保护）。
- key 是 bearer token：签发后不随 AK/SK 失效；靠 TTL/吊销控制；不进日志、不进沙箱。

## 6. hdkitservice 设计

### 6.1 代码结构建议

```text
com.huaweicloud.hdkitservice
  controller/SandboxController.java          # 现有入口，增加 devbox 分支与 kill/refresh
  service/SandboxService.java               # 现有 legacy 逻辑保留
  service/devbox/DevboxSandboxService.java   # 新业务层
  service/devbox/DevboxClient.java           # DevBox REST 客户端
  service/devbox/StsClient.java              # STS GetCallerIdentity
  service/devbox/SandboxKeyService.java      # 发 key / 校验 / 吊销
  service/devbox/SandboxTenantService.java   # 租户表
  service/devbox/SandboxQuotaService.java    # 每 tenant 1 台
  service/devbox/SandboxReconcileTask.java   # 暂停回收 / 孤儿清理
  service/devbox/SandboxLock.java            # Redis 分布式锁
  model/devbox/*                             # DTO / 实体
  repository/devbox/*                        # JPA repositories
```

- `SandboxService` 按 `backend` 委派：`legacy` 走现有逻辑，`devbox` 走 `DevboxSandboxService`。
- 现有 `DevStationClient`、`SandboxSession`、dashboard 查询不动。
- 新审计写独立表，不写 `sandbox_session`，避免本版看板口径变化。

### 6.2 API 契约

#### 6.2.1 connect

`POST /rest/developer/server/hdkitservice/connect`

请求头：

```http
X-HW-AK: <user ak>
X-HW-SK: <user sk>
X-HW-Security-Token: <optional>
X-Sandbox-Key: <optional, 复用旧 key>
```

请求体：

```json
{
  "backend": "devbox",
  "pool_type": "ephemeral",
  "env": {},
  "git": {}
}
```

响应（新增字段，legacy 字段保持兼容）：

```json
{
  "backend": "devbox",
  "sandbox_key": "sbx_...",
  "sandbox_key_expires_at": "2026-12-01T00:00:00Z",
  "public_sandbox_id": "sbx_pub_...",
  "envd_url": "https://<tunnelId>-49983.devbox-s2.hwtunnel.com",
  "envd_connect_token": "...",
  "envd_access_token": "...",
  "envd_token_expiration": 1796000000,
  "tunnel_id": "<8 位别名>",
  "state": "running",
  "started": true,
  "pool_type": "ephemeral",
  "expires_at": "2026-11-24T12:00:00Z"
}
```

- `sandbox_key` 仅在新签发时返回；复用时不返回，客户端继续用自己带的 key。
- `public_sandbox_id` 是工具面 `workspace_id`；DevBox UUID 不返回。
- `envd_*` 是单沙箱凭证，客户端只存内存，不落盘、不日志。
- 应用端口 URL 不单独下发固定模板；客户端从 `envd_url` 的主机名派生：保留域名后缀，把 `-49983` 换成 `-<port>`。
- `pool_type=persistent` 在 devbox 后端返回 `HDKIT_POOL_NOT_SUPPORTED`（v1 只做 ephemeral）。

#### 6.2.2 refresh

`POST /rest/developer/server/hdkitservice/sandbox/refresh`

请求头：`X-Sandbox-Key`。请求体：`{ "sandbox_id": "sbx_pub_..." }`。

响应：与 connect 的 `envd_url` / `envd_connect_token` / `envd_access_token` / `envd_token_expiration` 相同。
用途：EnvD token 临近过期或数据面 401 时刷新连接，不重新认证、不新建沙箱。
实现：hdkitservice 调 DevBox `POST /sandboxes/{id}/connect` 时对运行中的沙箱使用 `resume:false`，避免把用户已暂停的沙箱误唤醒；沙箱已暂停时返回 `HDKIT_SANDBOX_NOT_READY`，由客户端重新走 connect 恢复。

#### 6.2.3 shutdown

`POST /rest/developer/server/hdkitservice/shutdown`

请求头：`X-Sandbox-Key`。请求体：

```json
{ "backend": "devbox", "session_id": "sbx_pub_..." }
```

响应：

```json
{
  "sandbox_id": "sbx_pub_...",
  "status": "paused",
  "message": "沙箱已关机，实例按平台暂停保留期回收（文档当前为 24 小时，待平台确认）"
}
```

- 只 pause，不 delete。
- 已 paused 返回 `already_paused`。
- 404/已删除返回 `HDKIT_SANDBOX_NOT_FOUND`。

#### 6.2.4 kill

`POST /rest/developer/server/hdkitservice/kill`

请求头：`X-Sandbox-Key`。请求体：

```json
{ "backend": "devbox", "sandbox_id": "sbx_pub_..." }
```

响应：`{ "sandbox_id": "...", "deleted": true }`。

- 真删除；404 视为已删除。
- legacy 后端返回 `HDKIT_KILL_NOT_SUPPORTED`。

#### 6.2.5 status（可选）

`GET /rest/developer/server/hdkitservice/sandbox/status?sandbox_id=...`

请求头：`X-Sandbox-Key`。响应：`{ "sandbox_id": "...", "state": "running|paused|deleted", "expires_at": "..." }`。
用途：诊断/清理；devkit 工具面不需要。

#### 6.2.6 管理吊销

`POST /rest/developer/server/hdkitservice/sandbox/keys/revoke`

请求头：`X-Sandbox-Admin-Token: <config secret>`。请求体：`{ "key_id": "..." }`。
只给运维/内部使用；不暴露给 devkit。

### 6.3 DevBox 控制面适配

| 业务动作 | DevBox 原生 API                | 说明                                                                             |
| -------- | ------------------------------ | -------------------------------------------------------------------------------- |
| 创建     | `POST /sandboxes`              | body：`templateID`、`timeout`、`envVars`、`metadata`、`lifecycle`                |
| 列表     | `GET /sandboxes`               | `metadata` 过滤、`limit`、`X-Next-Token`；无过滤会返回 namespace 全部沙箱        |
| 查询     | `GET /sandboxes/{id}`          | 返回 UUID/alias、状态、`envdUrl`、`tunnelId`                                     |
| 连接     | `POST /sandboxes/{id}/connect` | 返回 `envdUrl`、`connectToken`、`envdAccessToken`、`tokenExpiration`、`tunnelId` |
| 暂停     | `POST /sandboxes/{id}/pause`   | 只 pause，记录保留                                                               |
| 恢复     | `POST /sandboxes/{id}/resume`  | 恢复后重新 connect 拿新 token                                                    |
| 改 TTL   | `POST /sandboxes/{id}/timeout` | 创建时设置，必要时续期                                                           |
| 删除     | `DELETE /sandboxes/{id}`       | 404 视为已删除                                                                   |

鉴权：`X-API-Key: <DEVBOX_API_KEY>`。Base URL：`DEVBOX_API_URL`。
测试环境的 DNS/网关覆盖只在测试脚本/测试配置中处理，不进入生产客户端。

### 6.4 创建与复用流程

```text
connect(AK/SK, optional key)
  ├─ STS -> principal_id / account_id
  ├─ 校验 key（如有）；无有效 key 则签发
  ├─ 获取 tenant 锁（Redis SET NX PX 30s）
  ├─ 查 sandbox_instance：tenant + ephemeral + active
  │    ├─ running -> connect 取新凭证
  │    ├─ paused  -> resume -> connect
  │    └─ error   -> 尝试 kill 后重建
  └─ 无记录 -> DevBox create（metadata 打租户标签）-> 写 DB -> connect
```

- 创建 body 的 `metadata`：
  - `devkit_tenant=<principal_id>`
  - `devkit_domain=<account_id>`
  - `devkit_principal_type=user`
  - `devkit_key_id=<key_id>`
  - `devkit_session=<public_sandbox_id>`
- 创建成功后先写 DB 再返回；DB 写失败时，后台对账任务清理孤儿。
- 官方文档明确 **创建不支持幂等**（非空 `Idempotency-Key` 返回 400）；所以 connect 必须先 list 再创建，超时/502 重试走“先 list 再复用”。
- 并发 connect 由 Redis 锁 + DB `slot` 唯一索引兜底；锁等待超时返回 `HDKIT_CONFLICT`。

### 6.5 归属校验

- `public_sandbox_id` 是唯一对外 ID；DB 记录 `tenant_id` 与 DevBox `backend_uuid` / `tunnel_id`。
- `shutdown` / `kill` / `refresh` / `status`：
  1. 校验 `X-Sandbox-Key`：hash 匹配、未过期、未吊销。
  2. 查 `sandbox_instance` by `public_id`。
  3. `instance.tenant_id == key.tenant_id`，否则 404 `HDKIT_SANDBOX_NOT_FOUND`。
- `connect` 复用只按 `tenant_id` 查，不按客户端提供的 sandbox ID。
- 每次 DevBox list 结果都做一次归属复核；不依赖 DevBox 自身隔离。
- 平台侧隔离边界是 **我们专属的 namespace + 唯一平台 key**：客户端永不持有平台 key；namespace 内所有沙箱都归我们的服务管理，业务层再按 tenant 细分。
- 如果平台无法提供专属 namespace，list 会看到其他团队的沙箱，本设计不成立，需要重新评审平台契约。

### 6.6 数据模型

| 表                 | 字段                                                                                                                                                                                    | 索引/约束                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `sandbox_tenant`   | `tenant_id` PK、`domain_id`、`principal_urn`、`principal_type`、`first_seen`、`last_seen`                                                                                               | `domain_id` 普通索引                                                                               |
| `sandbox_key`      | `key_id` PK、`key_hash`、`tenant_id`、`created_at`、`expires_at`、`revoked_at`、`last_used_at`                                                                                          | `key_hash` 唯一；`tenant_id` 索引                                                                  |
| `sandbox_instance` | `public_id` PK、`tenant_id`、`domain_id`、`backend`、`backend_uuid`、`tunnel_id`、`template`、`state`、`pool_type`、`active_slot`、`created_at`、`expires_at`、`paused_at`、`last_seen` | `active_slot` 唯一（`tenant_id:pool_type`，删除后置 NULL）；`tenant_id`、`state`、`paused_at` 索引 |
| `sandbox_audit`    | `id` PK、`tenant_id`、`domain_id`、`action`、`sandbox_id`、`result`、`error_code`、`duration_ms`、`created_at`                                                                          | `created_at`、`tenant_id` 索引                                                                     |

- 不存 AK/SK、平台 key、sandbox key 明文、EnvD token。
- `backend_uuid` = DevBox UUID；`tunnel_id` = 8 位别名；两者都存。
- `active_slot` 用于保证每 tenant 每 pool 只有一条活跃记录；MySQL 唯一索引允许多个 NULL。

### 6.7 生命周期与回收

- 创建时设置 `timeout`（官方范围 10–86400 秒；建议默认 1 小时、最大 24 小时，配置化）；超时 kill。
- `shutdown` -> pause，记 `paused_at`。
- **暂停保留期存在文档不一致**：API 文档说 Manager 不自动过期清理暂停记录；免责声明说暂停保留期当前为 24 小时。设计按平台确认值为准；默认按 24 小时（`SANDBOX_PAUSED_RECLAIM_DAYS=1`）设计回收任务，平台确认更长后再调。
- 后台任务每小时清理 `state=paused AND paused_at < now - SANDBOX_PAUSED_RECLAIM_DAYS` 的沙箱，调用 DevBox delete，DB 标记 deleted；如平台确认暂停记录不会自动删除，此任务就是我们唯一的回收保障。
- 后台对账任务：
  - list DevBox 沙箱，按 `devkit_tenant` 过滤；
  - DB 无记录且超过 grace period -> 删除孤儿；
  - DB 有记录但 DevBox 404 -> 标记 deleted；
  - 同一 tenant 多条活跃记录 -> 保留最早记录，删除多余。
- 平台池容量不足 -> 429 `HDKIT_CAPACITY_INSUFFICIENT`，带 `Retry-After: 60`，不自动重试风暴。

### 6.8 错误映射

| 场景                 | 业务错误码                        | HTTP    | 客户端文案/动作          |
| -------------------- | --------------------------------- | ------- | ------------------------ |
| STS 401/403          | `HDKIT_IAM_ERROR`                 | 401/403 | AK/SK 无效，提示重新配置 |
| 非 user principal    | `HDKIT_UNSUPPORTED_PRINCIPAL`     | 403     | v1 不支持该身份类型      |
| key 无效/过期/吊销   | `HDKIT_SANDBOX_KEY_INVALID`       | 401     | 重新 connect 换 key      |
| 沙箱不存在/跨租户    | `HDKIT_SANDBOX_NOT_FOUND`         | 404     | 按不存在处理             |
| resume/连接未就绪    | `HDKIT_SANDBOX_NOT_READY`         | 409     | 重试/提示稍后            |
| DevBox 容量不足      | `HDKIT_CAPACITY_INSUFFICIENT`     | 429     | 友好文案 + Retry-After   |
| DevBox 配额/隧道配额 | `HDKIT_QUOTA_EXCEEDED`            | 429     | 释放/等待                |
| 平台 key 无效        | `HDKIT_DEVBOX_AUTH_FAILED`        | 503     | 服务端配置错误，告警     |
| 平台 5xx/网络        | `HDKIT_UPSTREAM_ERROR`            | 502     | 透传/重试                |
| 请求格式错误         | `HDKIT_INVALID_REQUEST`           | 400     | 参数错误                 |
| persistent 请求      | `HDKIT_POOL_NOT_SUPPORTED`        | 400     | v1 只支持 ephemeral      |
| credentials 请求     | `HDKIT_CREDENTIALS_NOT_SUPPORTED` | 400     | devbox 不注入凭证        |
| kill legacy          | `HDKIT_KILL_NOT_SUPPORTED`        | 400     | legacy 不支持删除        |

`GlobalExceptionHandler` 的 `STATUS_MAP` 增加上述新码；429 双码继续带 `Retry-After: 60`。

### 6.9 配置项

| 配置                             | 默认                                         | 说明                                                         |
| -------------------------------- | -------------------------------------------- | ------------------------------------------------------------ |
| `SANDBOX_BACKEND_DEVBOX_ENABLED` | `false`                                      | 服务端总开关；关闭时 devbox 请求返回 `HDKIT_DEVBOX_DISABLED` |
| `DEVBOX_API_URL`                 | `https://devbox.developer.myhuaweicloud.com` | DevBox Manager                                               |
| `DEVBOX_API_KEY`                 | 无                                           | 平台 key，secret；只从环境/密钥管理注入                      |
| `DEVBOX_TEMPLATE_EPHEMERAL`      | 无                                           | 默认模板 ID；需平台提供预装 nginx 的模板                     |
| `DEVBOX_APP_URL_DOMAIN_OVERRIDE` | 空                                           | 可选：覆盖从 `envd_url` 派生的预览域名（测试用）             |
| `DEVBOX_SANDBOX_TIMEOUT_SECONDS` | `3600`                                       | 创建 TTL，范围 10–86400                                      |
| `SANDBOX_KEY_TTL_DAYS`           | `7`                                          | sandbox key TTL                                              |
| `SANDBOX_KEY_MAX_PER_TENANT`     | `5`                                          | 有效 key 上限                                                |
| `SANDBOX_PAUSED_RECLAIM_DAYS`    | `1`                                          | 暂停沙箱回收天数（文档当前暂停保留 24h，待平台确认）         |
| `SANDBOX_RECONCILE_CRON`         | 每小时一次                                   | 暂停回收/孤儿对账任务                                        |
| `STS_ENDPOINT`                   | `https://sts.cn-north-4.myhuaweicloud.com`   | STS 端点                                                     |
| `STS_FALLBACK_ENDPOINTS`         | `ap-southeast-3,global`                      | 网络/5xx 回退                                                |
| `SANDBOX_ADMIN_TOKEN`            | 无                                           | 管理吊销端点 token                                           |

### 6.10 平台契约

完整问题清单见 `docs/sandbox-platform-contract-questions.md`。官方文档已明确的项（API 入口、原生 API、TTL、EnvD 直连、应用端口格式、metadata/list、HTTP 错误状态）不再重复询问；P0 只剩：

1. 专属 namespace 与平台 key 的数量/权限/轮换。
2. 正式池容量、每 namespace/key 上限、QPS、暂停是否占配额。
3. 模板清单与 nginx；自定义模板流程。
4. 暂停保留期（文档 24h vs Manager 不自动过期）与 resume 可靠性。
5. EnvD token 有效期/刷新/数据面限制。
6. API 版本/废弃策略与完整错误码表。

## 7. devkit 设计

### 7.1 模块结构

```text
plugins/huaweicloud-core/src/sandbox/
  backend.mjs            # legacy/devbox 选择与 connect/shutdown/kill/refresh
  hdkitservice-api.mjs   # 增加 devbox 请求、X-Sandbox-Key
  devbox/
    workspace.mjs        # workspace 连接状态（public id / envd url / token）
    envd-client.mjs      # 数据面：命令/文件/PTY
    envd-frames.mjs      # Connect 帧解析/生成（如不 vendored SDK）
    pty-session.mjs      # 持久 PTY 会话
  session-manager.mjs    # 现有部署/上传逻辑，exec/upload 增加 devbox 分支
  sandbox-pool.mjs       # devbox 只允许 ephemeral
```

- 旧 `devbox-api.mjs` / `devbox-tools.mjs` 不沿用；新实现按本设计重写。
- `deployNginx` / `deployCheck` / `uploadProject` 的通用逻辑保留，只替换底层 exec/files 传输。
- DevBridge 相关逻辑只在 legacy 路径使用；devbox 不创建 DevBridge key、不装 keepalive。

### 7.2 workspace 状态

`connect` 成功后，devkit 在内存中记录：

```js
{
  backend: 'devbox',
  publicSandboxId: 'sbx_pub_...',
  sandboxKey: 'sbx_...',
  sandboxKeyExpiresAt: '...',
  envdUrl: 'https://...',
  envdConnectToken: '...',
  envdAccessToken: '...',
  envdTokenExpiration: 1796000000,
  tunnelId: '...',
  expiresAt: '...'
}
```

- 按 `workspace_id`（= `public_sandbox_id`）索引。
- 不落盘；进程重启后通过 `connect(AK/SK)` 重新获取。
- 应用端口 URL 从 `envdUrl` 主机名派生（`-49983` → `-<port>`），不存固定模板。
- pause/resume 后以 connect/resume 返回的最新 `envdUrl`/`tunnelId`/token 覆盖旧值；不要假设 URL 不变。
- 日志/错误中不打印 key/token。

### 7.3 数据面客户端

优先方案（推荐）：**vendored 官方 DevBox JS SDK 的数据面类**。

- 将官方 `devbox-js-sdk`（MIT）固定版本放入 `plugins/huaweicloud-core/vendor/devbox-sdk/`，只使用 `Transport`、`Commands`、`Filesystem`、`Pty`。
- 用 `envdUrl` + 单沙箱 token 构造 `Transport`：

```js
new Transport(envdUrl, {
  headers: {
    Cookie: `relay_token=${connectToken}`,
    'X-Access-Token': accessToken,
    'E2B-Sandbox-Id': devboxSandboxId,
  },
});
```

- 不调用 SDK 控制面（不使用平台 key）；`Sandbox` 的 create/connect/pause/resume/kill 由 hdkitservice 负责。
- token 临近过期或 401 时，调 hdkitservice `sandbox/refresh` 获取新连接，重建 Transport 并重试一次；hdkitservice 内部用 DevBox connect `resume:false`，不会误唤醒已暂停的沙箱。
- 如果 refresh 返回 `HDKIT_SANDBOX_NOT_READY`（沙箱已暂停），客户端重新走 connect 恢复，并使用返回的最新 `envdUrl`/token。
- 备选方案：如果 vendored SDK 不可行，按官方文档的 ConnectRPC 帧格式实现最小客户端；不在 v1 首选。

### 7.4 connect / shutdown / kill

| 工具                                  | devbox 行为                                                                                         |
| ------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `connect`                             | 调 `/connect`，带 `backend=devbox`、`pool_type=ephemeral`；保存 workspace 状态；返回 `workspace_id` |
| `shutdown`                            | 调 `/shutdown` + `X-Sandbox-Key`；只 pause                                                          |
| `kill`                                | 调 `/kill` + `X-Sandbox-Key`；真删除；二次确认                                                      |
| `check_user`                          | devbox 本地返回 `{ realnameVerified: true, agreementSigned: true, notApplicable: true }`            |
| `sign_agreement`                      | devbox 本地返回 `notApplicable: true`                                                               |
| `credentials`                         | devbox 本地返回 `HDKIT_CREDENTIALS_NOT_SUPPORTED`                                                   |
| `renew_tunnel` / `keepalive_watchdog` | devbox 本地返回 `notApplicable: true`                                                               |

- `connect` 失败 502/504：保留现有 30s/45s 重试；服务端幂等复用保证不重复创建。
- `connect` 返回 401 `HDKIT_SANDBOX_KEY_INVALID`：用 AK/SK 重新 connect 一次。
- `shutdown`/`kill` 返回 401：重新 connect 换 key 后重试一次。

### 7.5 命令执行

#### exec_one_shot

- 调用 EnvD `Process/Start`（`/bin/bash -l -c <command>`，非 PTY），等待结束，返回 `stdout/stderr/exitCode`。
- 超时返回部分输出 + `timedOut: true`。
- 不保留 shell 状态。

#### exec_with_session

- 每个 workspace 复用一个 PTY `/bin/bash`（rows=30，cols=100），首次启动时 `stty -echo`。
- 执行命令：
  1. 发送 `<command>; printf '\n__DEVKIT_DONE__%s\n' $?`；
  2. 订阅 `Process/Connect` 事件流，读取 `data.pty`，直到 sentinel；
  3. 去掉 sentinel、ANSI 控制序列、命令回显，返回 stdout + exitCode。
- 超时：发送 `Ctrl+C`（0x03），返回部分输出 + `timedOut: true`。
- `close_session`：发送 `exit`，断开事件流；不删除沙箱。
- resume 后 PTY 进程消失：下次调用检测到流结束/PID 不存在，自动重建，返回 `sessionReset: true`。
- 不静默降级为 one-shot。

### 7.6 文件上传

- `upload_file`：用 EnvD Filesystem `POST /files?path=<remote>`（二进制），不再 base64 分片/HTTP tunnel。
- `upload_project`：
  1. 本地打 tar.gz（沿用现有 `createTarGz` 工具函数）；
  2. 上传到 `/tmp/devkit-upload-<random>.tar.gz`；
  3. `mkdir -p /workspace && tar -xzf ... -C /workspace && rm -f ...`；
  4. 校验 md5；默认路径 `/workspace/<project>`。
- 大文件/大项目若遇到平台单请求限制，再引入分块上传；v1 先按单请求实现并记录限制。

### 7.7 部署与预览

- `deploy_nginx`：走现有 nginx 配置/校验逻辑，底层 exec 用 EnvD；平台模板必须预装 nginx。
- `deploy_check`：检查 nginx、端口、预览 URL；返回 `server: 'nginx'`。
- `expose_tunnel`：不再使用 DevBridge；从最新 `envdUrl` 的主机名派生：保留域名后缀，把 `-49983` 换成 `-<port>`。

```text
https://<tunnelId>-<port>.<envdUrl 的域名后缀>
```

- 预览公开；应用监听 `0.0.0.0`；数据库/内部服务绑定 `127.0.0.1`；全栈走 nginx 单端口 + `/api` 反代。
- 不做 wildcard DNS/TLS/反代；DevBox 平台负责域名和证书。
- `renew_tunnel` / `keepalive_watchdog` 在 devbox 后端直接返回不适用。

### 7.8 skill 调整

`huawei-sandbox/SKILL.md` 需要同步：

- devbox 后端只支持 `ephemeral`；`persistent` 只在 legacy 路径可用，或明确报错。
- `check_user` / `sign_agreement` 不再作为 devbox 前置门禁。
- `credentials` 在 devbox 不支持。
- 预览使用 DevBox 端口 URL；不再有 DevBridge 续期/keepalive。
- `shutdown` = pause；`kill` = delete；删除需二次确认。
- 公开预览 + 单端口 + 本地绑定口径不变。
- 不对外提“国际站”，统一称“平台资源池”。

## 8. 关键流程

### 8.1 connect（新用户）

```text
devkit -> hdkitservice /connect (AK/SK, backend=devbox)
hdkitservice -> STS (AK/SK) -> principal_id/account_id
hdkitservice -> find tenant/key; issue key if needed
hdkitservice -> find active sandbox by tenant; none
hdkitservice -> DevBox create(template, timeout, metadata)
hdkitservice -> DevBox connect -> envdUrl/token
hdkitservice -> DB insert sandbox/key/audit
hdkitservice -> response
devkit -> save workspace state; return workspace_id
```

### 8.2 connect（复用/恢复）

```text
devkit -> /connect (AK/SK, optional X-Sandbox-Key)
hdkitservice -> STS -> tenant
hdkitservice -> find active sandbox
  running -> DevBox connect -> fresh token
  paused  -> DevBox resume -> connect -> fresh token
hdkitservice -> response (no new key if key reused)
```

### 8.3 exec / files

```text
devkit -> EnvD <envdUrl> (Cookie/X-Access-Token/E2B-Sandbox-Id)
  Process/Start | Process/Connect | Process/SendInput | Filesystem/*
EnvD 401/403 -> devkit -> hdkitservice /sandbox/refresh -> new token -> retry once
hdkitservice 401 -> devkit -> /connect (AK/SK) -> new key/connection -> retry once
```

### 8.4 pause / resume / kill

```text
shutdown -> hdkitservice -> ownership check -> DevBox pause -> DB paused_at
connect  -> hdkitservice -> DevBox resume -> connect -> 用返回的最新 envdUrl/token 覆盖 workspace
kill     -> hdkitservice -> ownership check -> DevBox delete -> DB deleted
```

- resume 不承接暂停前剩余时长，从恢复成功重新计算 timeout。
- 恢复依赖原节点/快照/隧道；409 `tunnel_expired` 表示原地址不可恢复，必须提示用户重建沙箱。
- 恢复后旧网络流不保证有效；客户端必须用 resume 返回的最新地址和凭证重建 EnvD/PTY 连接。

### 8.5 跨租户

```text
A 的 key + B 的 public_sandbox_id
hdkitservice -> key.tenant=A, instance.tenant=B -> 404
（不返回“存在但不属于你”）
```

## 9. 安全与隔离

- 平台 DevBox key：只在 hdkitservice 配置/密钥管理；日志、响应、异常一律脱敏。
- 用户 AK/SK：只在 STS 调用中使用；不落库、不进日志、不进沙箱。
- sandbox key：只存 hash；明文只在签发响应出现一次；客户端只存内存。
- EnvD token：单沙箱、短时；客户端只存内存；不进日志。
- 跨租户：所有操作按 tenant 校验；统一 404。
- 预览：公开口径；只暴露预览端口；内部服务本地绑定；不在前端放凭证。
- 审计：tenant hash、action、sandbox public id、结果、错误码、耗时；不含任何凭证。
- 管理端点：`SANDBOX_ADMIN_TOKEN` 保护；不暴露给 devkit。
- 日志脱敏：在现有 `LOG_MASK_KEYS` 基础上增加 `sandbox_key`、`envd_connect_token`、`envd_access_token`、`devbox_api_key`。

## 10. 配额与容量

- 每 tenant 1 台 ephemeral；再次 connect 复用；新建需先 kill。
- 不设 domain 硬配额；只做监控，后续需要再加软配额。
- 全局容量由平台池决定；容量不足返回 429 + 友好文案 + `Retry-After: 60`。
- 暂停沙箱按 `SANDBOX_PAUSED_RECLAIM_DAYS`（默认 1 天，待平台确认）回收；孤儿由对账任务清理。
- 暂停沙箱是否占用平台配额/计费，待平台确认；如果占用，需要把暂停回收时间调得更短。
- 不做 persistent；后续如需，再按 1+1 设计。

## 11. 测试方案

### 11.1 单元测试

- STS 响应解析、principal 类型判定、tenant/domain 映射。
- key 签发/校验/过期/吊销/上限。
- 归属校验、跨租户 404。
- 配额（同 tenant 复用、第二台拒绝/复用）。
- DevBox 错误码映射。
- `active_slot` 唯一约束与并发。
- PTY sentinel/ANSI 清理/超时。
- 上传 tar/md5。

### 11.2 集成测试

- Mock DevBox Manager：create/list/connect/pause/resume/delete/404/429/503。
- Mock EnvD：Process/Start、Process/Connect、Filesystem、PTY 事件帧。
- 模拟两租户、同一 domain 两子账号、不同 domain。
- 模拟 key 过期、401、refresh、重试。

### 11.3 真实 E2E

- 账号 A（国际站子账号）与 B（国内主账号）。
- connect → create → exec → upload → deploy_nginx → preview 200 → pause → connect/resume → exec → kill → list 空。
- 同 tenant 二次 connect 复用；第二台不新建。
- 跨租户 A/B 互不可见、互不可操作。
- key 过期/吊销后的 401/refresh。
- 平台池容量不足时的友好错误。
- legacy 默认路径回归全绿。

### 11.4 门禁

- `npm test`
- `npm run lint`
- `npm run validate`
- `npm run pack:verify`
- hdkitservice 现有单测/集成测试 + 新增 devbox 测试。

## 12. 灰度与回退

- 服务端 `SANDBOX_BACKEND_DEVBOX_ENABLED=false` 默认关闭；关闭时 devbox 请求返回 `HDKIT_DEVBOX_DISABLED`。
- 客户端 `HW_SANDBOX_BACKEND=legacy` 默认；`devbox` 仅灰度账号启用。
- 灰度顺序：内部测试账号 → 小范围用户 → 默认 devbox（如产品确认）→ legacy 仅保留为回退。
- 回退：客户端切 `legacy` 或服务端关开关；已创建的 DevBox 沙箱不迁移，继续用 DevBox 工具或等待回收。
- 旧 gateway / 旧 devkit 改动按需求文档清理清单处理；新路径稳定前不删除旧文件。

## 13. 风险与待确认

| 风险/待确认                                      | 影响                     | 应对                                                            |
| ------------------------------------------------ | ------------------------ | --------------------------------------------------------------- |
| 平台正式契约未确认（key/namespace/容量/模板）    | 阻塞上线                 | 先完成 `docs/sandbox-platform-contract-questions.md` 的 P0 确认 |
| 平台模板未预装 nginx                             | 部署链路不可用           | 平台提供模板；不在 devkit 做 Python fallback                    |
| DevBox API/EnvD SDK 版本漂移                     | 数据面不兼容             | 锁定版本；契约测试；vendored SDK 固定                           |
| 暂停保留期文档不一致（API 文档 vs 免责声明 24h） | 资源泄漏/成本/体验       | 按平台确认；默认 24h 回收；无自动过期则依赖回收任务             |
| resume 后应用端口 URL 可能变化                   | 用户拿到旧链接打不开     | 以 resume 返回的最新地址覆盖；提示用户重新获取                  |
| resume 后 EnvD 503 / 隧道未就绪                  | 用户体验                 | 重试 + 明确提示；平台确认                                       |
| PTY sentinel/ANSI/超时复杂                       | exec_with_session 不稳定 | 早期原型 + 单测；超时 Ctrl+C                                    |
| 平台 key 泄露                                    | 全部租户风险             | 只存服务端；轮换；最小权限；审计                                |
| key/token 泄露                                   | 单租户/单沙箱风险        | 只存内存；key 7 天 TTL；token 按平台 TTL；吊销；脱敏            |
| 同 tenant 并发 connect 重复创建                  | 配额/成本                | Redis 锁 + DB slot + 对账清理                                   |
| 测试环境 DNS/网关 IP 不一致                      | 本地测试失败             | 仅测试脚本覆盖；生产用平台 DNS                                  |
| 无 domain 配额导致池被少数主账号占满             | 容量风险                 | 监控 + 平台容量；后续可加软配额                                 |
| agency/临时凭证                                  | 部分用户不可用           | v1 明确不支持；后续单独设计                                     |
| 看板口径切换                                     | 指标跳变                 | 本版不改；后续单独做变更说明/回填                               |

## 14. 实施阶段

### 阶段 0：平台契约与探针

- 与平台确认 `docs/sandbox-platform-contract-questions.md` 的 P0 项。
- 以官方文档为基线，重点验证文档不一致/未说明项：暂停保留期、`allowPublicTraffic=false`、`default` 模板是否含 nginx、EnvD token 有效期、创建幂等行为。
- 用测试 key 验证：create/list/connect/pause/resume/delete、metadata 过滤、EnvD token、PTY、应用端口 URL、nginx 模板。
- 产出：更新后的 P0 探针报告（不含密钥）。

### 阶段 1：hdkitservice 控制面

- STS client、tenant/key/audit 表、key 服务、配额、DevBox REST client、connect/shutdown/kill/refresh/status。
- 归属校验、Redis 锁、唯一 slot、错误映射、回收/对账任务。
- 单测 + mock DevBox 集成测试。

### 阶段 2：devkit 数据面

- backend provider、workspace 状态、EnvD client（vendored SDK）、PTY、files、upload、deploy/preview、tool 映射、skill 调整。
- 单测 + mock EnvD + 真实 E2E（A/B 账号）。
- legacy 回归。

### 阶段 3：生产化与灰度

- 配置/密钥注入、日志脱敏、监控告警、管理吊销、清理任务。
- 灰度账号、回退演练、文档（部署/运维/排障）。
- 旧代码清理（按需求文档清单，确认后执行）。

## 15. 验收对照

| 需求验收          | 设计覆盖                     |
| ----------------- | ---------------------------- |
| A/B 账号全链路    | 第 8 节流程 + 第 11.3 节 E2E |
| 同 tenant 复用    | 6.4 + 8.2                    |
| 跨租户 404        | 6.5 + 8.5                    |
| key 生命周期      | 5.3 + 6.2                    |
| PTY 状态          | 7.5                          |
| nginx 模板        | 6.9 + 7.7                    |
| legacy 回退       | 6.1 + 12                     |
| 无凭证泄漏        | 9                            |
| 容量不足友好错误  | 6.8 + 10                     |
| 工具名/skill 兼容 | 7.4 + 7.8                    |

## 16. 事实依据

- STS `GetCallerIdentity` 返回 `account_id`、`principal_id`、`principal_urn`；`principal_id` 经 IAM `KeystoneShowUser` 验证为 IAM 用户 ID。
- STS 在 `cn-north-4`、`ap-southeast-3` 对国际站子账号和国内主账号均可调通。
- 官方文档确认：管理面 `X-API-Key`、Key 对应 Namespace、原生 API、`timeout` 10–86400 秒、EnvD 直连（`envdUrl` + `relay_token` + `E2B-Sandbox-Id`）、应用端口地址派生、metadata/list、HTTP 错误状态。
- 官方文档明确创建**不支持幂等**；暂停保留期文档内部不一致（API 文档说 Manager 不自动过期，免责声明说当前 24 小时）；`allowPublicTraffic=false` 测试环境与文档不一致。
- DevBox 原生 API 与 E2B 兼容接口均可用；默认模板可用；应用端口 URL 可用；pause/resume 可用；metadata 过滤可用；DevBox 在 Namespace 级隔离，同一 Namespace 内 list 返回全部沙箱，业务层必须按 metadata + DB 校验归属。
- 国际站子账号与国内主账号均完成过 key → create → exec → delete；`capacity_unavailable` 为测试池临时无算力。
- 以上事实仅作为设计输入，不复用旧 gateway/旧 adapter 代码。
