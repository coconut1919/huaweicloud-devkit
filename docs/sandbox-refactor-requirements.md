# 沙箱功能重构需求

> 状态：草案（待评审）  
> 日期：2026-11-24  
> 范围：huaweicloud-devkit V1 `dev` 分支、hdkitservice 沙箱后端、平台 DevBox 资源池  
> 说明：上一版实现（devkit-sandbox-gateway、E2B facade、proxy、wildcard）全部丢弃，本文是新方案的唯一需求基线。

## 1. 背景

- 现有沙箱链路是 devkit → hdkitservice → DevStation，用户 AK/SK 直接用于创建和使用沙箱。
- 该链路受实名、协议、子账号限制，国际站账号无法正常使用。
- AI Shell 的做法是：用户 AK/SK 只用于认证，服务端持有沙箱平台凭证，沙箱归平台租户，不绑定用户账号。
- 平台侧将提供与 AI Shell 同类的 DevBox 资源池；认证、key、租户、配额、生命周期由业务层自建。
- 上一版把“参考 AI Shell”做成了“复刻 AI Shell 的对外形态”，引入 E2B 兼容层、自有域名、wildcard DNS/TLS 和反向代理，范围膨胀。本版全丢重写。

## 2. 目标

- 沙箱不再绑定用户账号站点：国内站、国际站、主账号、子账号都能 connect 并拿到可用沙箱。
- 保留现有 `huaweicloud_sandbox_*` 工具名和 `huawei-sandbox` skill 主流程。
- 业务层收进 hdkitservice，不新增独立 gateway。
- 预览使用 DevBox 自带端口 URL，公开预览可接受。
- v1 只做 ephemeral + pause/resume，不做独立数据盘。
- legacy DevStation 路径保留，默认不切，开关可回退。

## 3. 非目标（v1 明确不做）

- 外部 E2B SDK 兼容（`/v2/sandboxes`、`X-API-KEY`、`getHost`）。
- 自有预览域名、wildcard DNS、wildcard TLS、反向代理。
- EnvD 代理（DevBox 自带 `envdUrl`）。
- 海外资源池、数据驻留。
- 独立数据盘、持久化池。
- 私密预览鉴权。
- 多后端 provider、计费、复杂审计。
- 看板统计口径切换（本版不改，后续单独做）。

## 4. 硬约束

- 不复用 AI Shell 的服务、key、代码作为生产依赖。
- 平台 DevBox API Key 只在 hdkitservice 服务端，不下发、不进日志、不进沙箱。
- 用户 AK/SK 只用于认证，不进入 DevBox。
- 不对外宣传“国际站支持”，统一称“平台资源池方案”。
- 工具向后兼容；默认 legacy，`HW_SANDBOX_BACKEND=devbox` 开关切新后端。
- 无硬性交付日期；平台正式池容量到位是上线前提。
- 方案一次定完整，不做“先复用 AI Shell 再自建”的中间态。

## 5. 角色与链路

| 角色         | 职责                                                                       |
| ------------ | -------------------------------------------------------------------------- |
| 用户 / agent | 提供 AK/SK，发起 connect、exec、部署、预览、关机、删除                     |
| devkit       | 工具面；connect 时用 AK/SK 换 sandbox key；后续带 key 调业务层；工具名不变 |
| hdkitservice | 业务层：认证、发 key、租户表、配额、生命周期、DevBox adapter               |
| DevBox       | 平台资源池：创建/查询/暂停/恢复/删除沙箱、命令、文件、应用端口 URL         |
| 平台侧       | 提供 DevBox 资源池、平台 key、namespace、模板、容量保障                    |

目标链路：

```text
devkit connect(AK/SK) -> hdkitservice
  hdkitservice: STS GetCallerIdentity -> principal_id / account_id
  hdkitservice: 发 sandbox key（tenant = principal_id）
  hdkitservice: 用平台 DevBox key 创建/复用沙箱（metadata 打租户标签）
  return sandbox key + public sandbox id + 预览信息

devkit exec/files/deploy/kill（带 sandbox key）-> hdkitservice -> DevBox
预览 -> DevBox 自带应用端口 URL
```

## 6. 租户与身份模型

### 6.1 结论

- `tenant_id` = `principal_id`（IAM 用户 ID，即 userid）。
- `domain_id` = `account_id`（主账号 ID），仅用于审计、统计和后续分组，不用于沙箱隔离或配额。
- 主账号的 AK/SK 也会落到一个 `user` 类型的 principal，拥有独立 `principal_id`，同样是一个独立沙箱租户。
- 同一主账号下的每个子账号拥有不同 `principal_id`，都是独立沙箱租户。
- IAM 层面子账号仍属于同一主账号；沙箱层面按独立账户处理。

### 6.2 为什么不用 account_id

- `account_id` 是主账号/domain 维度，同一主账号下所有子账号相同。
- 若用它做租户，A、B 两个子账号会被当成同一个人，A 能看到、能删 B 的沙箱。
- DevBox 本身不隔离租户（P0 已确认），业务层不做归属校验就会串。

### 6.3 实测依据

- `STS GetCallerIdentity` 返回：
  - `account_id`：主账号/domain ID。
  - `principal_id`：IAM 用户 ID。
  - `principal_urn`：`iam::<account_id>:user:<user_name>`。
- 用 `IAM KeystoneShowUser --user_id=<principal_id>` 反查，返回的 `user.id` 与 `principal_id` 一致，`user.domain_id` 与 `account_id` 一致。
- `STS GetCallerIdentity` 在 `cn-north-4` 与 `ap-southeast-3` 对国际站、国内站账号均可调通。
- AK/SK 轮换不改变 `principal_id`；同一用户的多个 key 对应同一租户。

### 6.4 身份类型

- v1 支持 `principal_urn` 为 `:user:` 的 IAM 用户（含主账号 AK/SK、子账号）。
- 委托/临时凭证（agency）的 `principal_urn` 不是 `:user:`，v1 明确报“不支持”，或后续单独定义租户命名空间，绝不与 user 混在一起。

### 6.5 key 模型

- sandbox key 是 bearer token，绑定 `tenant_id`，不绑定某一把 AK。
- 默认 7 天有效期，只存 hash，可吊销，401 自动重签一次。
- 同一租户可有多张 key；AK 轮换后旧 key 仍有效，直到过期或吊销。
- key 不能进日志、不能进沙箱、不能发群；客户端只持有 key，不持有平台 key。

### 6.6 看板与统计

- 本版不改现有看板统计口径。
- 后续计划把“每个独立账户（`principal_id`）”作为一个用户统计口径；子账号单独计数，主账号 principal 计一个用户。
- 这是一次指标口径变更，切换时需要说明和必要的回填，避免用户数/DAU 突跳。
- 现有 `generatorUserIDHash` 按 `domain_id` 计算，属于主账号级；沙箱租户不复用它，后续看板切换时再单独设计 principal 级 hash。

## 7. 功能需求

### 7.1 connect 与发 key

- 输入：AK/SK，可选 security token。
- hdkitservice 调 STS `GetCallerIdentity`，取 `principal_id`、`account_id`、`principal_urn`。
- `principal_urn` 不是 `:user:` 时返回明确的“v1 不支持该身份类型”错误。
- 不查实名、不查协议；只验签。
- 按 `tenant_id` 查已有 key：有效则复用，否则签发新 key。
- 按 `tenant_id` 查已有沙箱：存在则复用/唤醒；不存在则用平台 DevBox key 创建。
- 返回：sandbox key、public sandbox id、模板、预览信息。
- 容量不足时返回友好错误，不自动重试风暴。

### 7.2 沙箱生命周期

- `connect`：创建或复用；同 tenant 只保留一台 ephemeral 沙箱。
- `shutdown`：DevBox pause，只关机不删除；实例保留，下次 connect 唤醒。
- `kill`：DevBox delete，真删除；仅开发者明确要求且二次确认后调用。
- TTL/续期：v1 按平台能力设置默认时长和上限（建议默认 1 小时、最长 24 小时）；具体值方案阶段定。
- pause/resume 后数据保留、应用 URL 以实测为准；resume 后数据面可能短暂不可用，工具要重试并给出明确提示。
- legacy 与 DevBox 之间不做数据迁移；切换后端要告知用户。

### 7.3 命令执行

- `exec_one_shot`：每次新连接，无 shell 状态；用于长命令、构建、安装。
- `exec_with_session`：每个（沙箱, 用户）复用一个 PTY shell，`cd`、env、alias 跨调用保留；用于交互式工作和有状态命令序列。
- `close_session`：断开 PTY，不删除沙箱。
- PTY 输出要处理 ANSI 控制序列，返回可读文本；设置超时，超时返回部分输出并明确标记。
- resume 后 PTY 进程可能不存在；工具要重建并明确返回“会话已重置”。
- 不允许把 `exec_with_session` 静默降级为 one-shot。

### 7.4 文件

- `upload_file` / `upload_project` 语义保持不变。
- 通过 hdkitservice 调 DevBox 文件接口；项目上传用 tar 打包，上传后校验 md5。
- 默认工作目录 `/workspace/<project>`；不使用 `/tmp` 作为项目目录。
- 大文件/大项目要分块或走专用上传通道，避免单次请求过大。

### 7.5 部署与预览

- v1 要求平台模板预装 nginx；`deploy_nginx` 走现有 nginx 流程，不再做 Python 静态服务器 fallback。
- 若平台无法提供预装 nginx 的模板，这是平台依赖阻塞项，需要重新评审，不在 devkit 内静默降级。
- `deploy_check` 检查 nginx、端口、预览 URL。
- `expose_tunnel` 返回 DevBox 自带应用端口 URL；不再使用 DevBridge。
- 预览公开可接受；只暴露预览端口；应用监听 `0.0.0.0`，数据库/内部服务绑定 `127.0.0.1`。
- 全栈应用统一走 nginx 单端口 + `/api` 反向代理，避免多端口暴露。

### 7.6 工具映射

| 现有工具                                 | DevBox 后端行为                                      |
| ---------------------------------------- | ---------------------------------------------------- |
| `huaweicloud_sandbox_check_user`         | 不适用/直接通过（不查实名/协议）                     |
| `huaweicloud_sandbox_sign_agreement`     | 不适用/直接通过                                      |
| `huaweicloud_sandbox_connect`            | 换 key + 创建/复用 DevBox 沙箱                       |
| `huaweicloud_sandbox_exec_one_shot`      | DevBox 命令执行，无状态                              |
| `huaweicloud_sandbox_exec_with_session`  | DevBox PTY，有状态                                   |
| `huaweicloud_sandbox_close_session`      | 断开 PTY                                             |
| `huaweicloud_sandbox_upload_file`        | DevBox 文件写入                                      |
| `huaweicloud_sandbox_upload_project`     | tar + 文件写入 + 校验                                |
| `huaweicloud_sandbox_deploy_nginx`       | 平台模板 nginx                                       |
| `huaweicloud_sandbox_deploy_check`       | nginx/端口/URL 检查                                  |
| `huaweicloud_sandbox_expose_tunnel`      | 返回 DevBox 应用端口 URL                             |
| `huaweicloud_sandbox_shutdown`           | DevBox pause                                         |
| `huaweicloud_sandbox_kill`               | DevBox delete（legacy 返回不支持）                   |
| `huaweicloud_sandbox_credentials`        | v1 不注入；明确返回不支持，后续再评估临时 AK/SK 注入 |
| `huaweicloud_sandbox_renew_tunnel`       | DevBox 后端不适用                                    |
| `huaweicloud_sandbox_keepalive_watchdog` | DevBox 后端不适用                                    |

### 7.7 legacy 回退

- 默认 `HW_SANDBOX_BACKEND=legacy`，现有 DevStation 路径不变。
- `HW_SANDBOX_BACKEND=devbox` 时走新链路。
- 切换只影响新连接；已存在的沙箱不跨后端迁移。
- legacy 模式下不得要求平台 DevBox key。

## 8. 配额与容量

- 每个 tenant（独立账户）1 台 ephemeral 沙箱。
- 同 tenant 再次 connect 复用已有沙箱，不新建；要新建需先 kill。
- 不设主账号/domain 级硬配额（按用户决定）。
- 全局受平台池容量限制；池满时返回友好文案，不自动重试风暴。
- 风险：一个主账号下大量子账号可各自占一台，可能吃光共享池；通过监控和平台容量兜底，后续如有需要再加 domain 软配额。
- 后续持久化池再评估 1+1（ephemeral + persistent），v1 不做。

## 9. 安全与隔离

- 每次沙箱操作都按 `tenant_id` 校验归属；跨租户统一返回 404，不泄露存在性。
- 沙箱 metadata 至少包含：
  - `devkit_tenant` = `principal_id`
  - `devkit_domain` = `account_id`
  - `devkit_principal_type` = `user` / `agency`
  - `devkit_key_id` = key 标识（审计用）
  - `devkit_session` = 会话标识（恢复用）
- 列表查询必须带 tenant 过滤并二次校验归属；不依赖 DevBox 自身隔离。
- 平台 DevBox key 只在 hdkitservice；日志、错误、响应中一律脱敏。
- 用户 AK/SK 只在认证时使用，不落库、不进日志、不进沙箱。
- sandbox key 只存 hash；明文只在签发响应中出现一次。
- 公开预览是产品口径；应用端口只暴露预览端口，内部服务本地绑定。
- 不在前端放密钥、管理凭证、平台 key。
- 审计最小集：tenant、operation、sandbox id、结果、错误码、时间；不含 AK/SK 和平台 key。

## 10. 平台契约（待平台确认）

以下问题需要平台侧书面确认，不能由 devkit 单方面假设：

1. 平台给的是一个平台 DevBox API Key + 共享 namespace，还是每用户/每租户一个 key/namespace？
2. 正式池容量、每账号/每 namespace 限额、并发创建限制分别是多少？
3. 模板：`default` 是否预装 nginx？还有哪些模板？模板 ID 是否稳定？
4. 管理面 endpoint、鉴权 header、API 版本（原生 / E2B 兼容）分别是什么？
5. 应用端口 URL 形态、是否默认公开、`allowPublicTraffic` 是否可用？
6. EnvD 版本、PTY 支持、`envdUrl` 获取方式？
7. pause/resume 语义：URL 是否不变、数据是否保留、resume 后数据面 503 是否已知/何时修复？
8. metadata 过滤/分页/限额；list 是否返回 namespace 全部沙箱？
9. 错误码、限流、配额、容量不足的契约？
10. 正式环境网络：是否仍需 `DEVBOX_GATEWAY_IP` 之类的覆盖？生产域名/TLS 由平台提供？
11. 平台 key 轮换/最小权限；是否支持创建、查询、删除权限分离？
12. 计费与审计口径。

## 11. 数据模型（最小）

| 表      | 关键字段                                                                                                                                    |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| tenant  | `tenant_id`、`domain_id`、`principal_urn`、`principal_type`、`first_seen`、`last_seen`                                                      |
| key     | `key_id`、`key_hash`、`tenant_id`、`created_at`、`expires_at`、`revoked_at`、`last_used_at`                                                 |
| sandbox | `public_id`、`backend_id`、`tunnel_id`、`tenant_id`、`domain_id`、`template`、`state`、`pool_type`、`created_at`、`expires_at`、`last_seen` |
| audit   | `id`、`tenant_id`、`domain_id`、`action`、`sandbox_id`、`result`、`error_code`、`created_at`                                                |

- 不存 AK/SK、不存平台 key、不存 sandbox key 明文。
- `backend_id` / `tunnel_id` 按 DevBox 实际返回保存；同一沙箱可能有两套 ID。

## 12. 验收标准

1. 国际站子账号 A 与国内主账号 B 均能完成 connect → create → exec → files → deploy → preview 200 → pause → resume → kill，删除后列表为空。
2. 同一 tenant 再次 connect 复用已有沙箱，不新建；要新建需先 kill。
3. 跨租户：A 不能 list/get/exec/kill B 的沙箱，统一 404。
4. key：签发、复用、过期、吊销、401 重签各测试通过；同一用户多 key 同租户。
5. PTY：`cd`、`export` 跨调用保留；`close_session` 断开；resume 后会话重置提示正确。
6. nginx：平台模板预装 nginx；`deploy_nginx`/`deploy_check`/`expose_tunnel` 通过；无 Python fallback。
7. legacy：默认后端现有测试全绿；`HW_SANDBOX_BACKEND=devbox` 可切换、可回退。
8. 安全：平台 key、AK/SK、sandbox key 不出现在日志、响应、沙箱文件中。
9. 容量不足：返回友好错误，无自动重试风暴。
10. 工具名、工具数量、skill 主流程保持兼容。

## 13. 迁移与清理

- 全丢重写：上一版 gateway、devkit DevBox 改动、旧方案文档不作为实现基线。
- 只保留已验证事实作为需求输入：DevBox 原生/E2B 接口行为、STS 字段、A/B 账号测试结果、pause/resume/端口 URL/capacity 现象。
- 清理清单在需求/方案定稿后单独确认，至少包括：
  - 回滚 devkit 4 个修改文件（`SKILL.md`、`session-manager.mjs`、`tools.mjs`、`tools.test.mjs`）。
  - 删除 3 个新增文件（`devbox-api.mjs`、`devbox-tools.mjs`、`docs/sandbox-devbox-p0.md`）。
  - 归档或删除 `devkit-sandbox-gateway`（不在 git，删除前先归档）。
  - 清理测试临时目录和已暴露的测试 key（生产前轮换）。
- 默认 legacy，DevBox 先灰度；回退只切开关。

## 14. 开放问题

- 平台契约（第 10 节）未确认。
- TTL 默认值与续期策略待定。
- `huaweicloud_sandbox_credentials` 的最终语义（不支持 / 临时 AK/SK 注入）待定。
- agency/临时凭证是否支持、何时支持。
- 看板切换到 principal 口径的时间点和指标变更说明。
- 当前真实并发峰值数字，方案阶段用监控补。
- 是否需要在后续增加 domain 软配额（本版不做）。

## 15. 事实依据（已验证）

- `STS GetCallerIdentity` 返回 `account_id`、`principal_id`、`principal_urn`；`principal_id` 经 `IAM KeystoneShowUser` 验证为 IAM 用户 ID。
- `STS GetCallerIdentity` 在 `cn-north-4`、`ap-southeast-3` 对国际站子账号和国内主账号均可调通。
- DevBox 同时提供原生 API 和 E2B 兼容接口；默认模板可用；应用端口 URL 可用；pause/resume 可用；metadata 过滤可用；DevBox 本身不做租户隔离。
- 国际站子账号与国内主账号均完成过 key → create → exec → delete；`capacity_unavailable` 为测试池临时无算力，非站点或网关问题。
- 以上事实仅作为需求输入，不代表复用上一版代码。
