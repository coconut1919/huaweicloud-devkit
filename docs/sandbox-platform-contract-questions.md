# DevBox 资源池对接：平台侧确认清单

> 版本：2026-11-24  
> 说明：我们已阅读官方文档 <https://huaweicloud.github.io/devspace-devbox/>，下面先列出“文档已明确、我们会按此实现”的内容，再列出“仍需平台确认”的项。  
> 优先级：**P0 阻塞方案定稿**；P1 影响实现细节；P2 影响运营和成本。  
> 回复方式：可直接在文末“回复模板”中逐条填写结论，或给出平台文档链接。

## 1. 背景与使用模型

我们正在为开发者工具提供“临时沙箱 + 预览”能力。最终用户用自己的华为云 AK/SK 登录我们的服务；我们的服务在服务端持有平台凭证，用 DevBox 资源池创建沙箱；沙箱归平台租户，不绑定最终用户的云账号。

| 项        | 我们的计划                                                                         |
| --------- | ---------------------------------------------------------------------------------- |
| 平台凭证  | 一个平台级 API Key，只在我们的服务端                                               |
| Namespace | 申请一个**专属 namespace**（我们所有用户共用，但不与其他团队混用），test/prod 分开 |
| 最终用户  | 每个 IAM 身份（主账号或子账号）一个独立租户，用不透明 ID 标识                      |
| 沙箱数量  | 每个用户 1 台 ephemeral 沙箱；再次连接复用；用完删除                               |
| 关机/恢复 | `shutdown` 用 pause；下次连接 resume；不承诺持久化数据盘                           |
| 沙箱用途  | 执行命令、上传文件、部署静态/SPA/SSR 应用、暴露一个预览端口                        |
| 数据面    | 客户端用平台返回的单沙箱连接凭证直连 EnvD；平台 key 不下发                         |
| 预览      | 使用 DevBox 应用端口 URL，公开访问                                                 |
| v1 不做   | 持久化数据盘、自定义域名、E2B 兼容、私密预览、多后端                               |

## 2. 文档已明确，我们按此实现

| 主题          | 文档结论                                                                                                                                                                                          | 出处                                                                                                                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 管理面入口    | 生产 `https://devbox.developer.myhuaweicloud.com`；使用 `X-API-Key`                                                                                                                               | [API 通用约定](https://huaweicloud.github.io/devspace-devbox/api/)                                                                                                                                            |
| Namespace     | API Key 对应的 Namespace 决定沙箱归属；调用时不需要传 Namespace                                                                                                                                   | 同上                                                                                                                                                                                                          |
| 沙箱 API      | 原生 `POST/GET /sandboxes`、`GET /sandboxes/{id}`、`POST /sandboxes/{id}/connect`、`/pause`、`/resume`、`/timeout`、`/refreshes`、`DELETE`；E2B 兼容接口同时可用                                  | [沙箱 API](https://huaweicloud.github.io/devspace-devbox/api/sandboxes)                                                                                                                                       |
| 创建幂等      | **不支持创建幂等**；非空 `Idempotency-Key` 返回 400 `unsupported_create_option`；创建超时/网络错误后应先 list，再决定是否重建                                                                     | 同上                                                                                                                                                                                                          |
| TTL           | `timeout` 10–86400 秒，默认 300 秒；`autoPause`/`autoResume`；`lifecycle.onTimeout` 为 `kill`/`pause`                                                                                             | 同上、[生命周期](https://huaweicloud.github.io/devspace-devbox/guide/lifecycle)                                                                                                                               |
| pause/resume  | pause 保存内存与磁盘；暂停期间不消耗本次 timeout；resume 依赖原节点/快照/隧道；运行中 resume 返回 409；connect 默认 `resume=true`；409 `tunnel_expired`/`tunnel_validity_insufficient` 有明确含义 | 同上                                                                                                                                                                                                          |
| EnvD 数据面   | 用 `envdUrl` + `Cookie: relay_token=<connectToken>` + `E2B-Sandbox-Id` + `E2B-Sandbox-Port: 49983`；支持命令、文件、PTY；ConnectRPC 单次/流式帧格式有文档                                         | [API 通用约定](https://huaweicloud.github.io/devspace-devbox/api/)、[进程](https://huaweicloud.github.io/devspace-devbox/api/processes)、[文件](https://huaweicloud.github.io/devspace-devbox/api/filesystem) |
| 连接凭证      | `connectToken` / `envdAccessToken`；`tokenExpiration` 是 Unix 秒；临近到期调用 connect 刷新；resume 后使用返回的最新地址与凭证                                                                    | [沙箱 API](https://huaweicloud.github.io/devspace-devbox/api/sandboxes)                                                                                                                                       |
| 应用端口      | 原生格式：从 `envdUrl` 保留域名后缀，把主机名里的 `-49983` 换成 `-<port>`；默认公开；`allowPublicTraffic=false` 时应用端口需 `X-Access-Token: <envdAccessToken>`                                  | [应用端口](https://huaweicloud.github.io/devspace-devbox/api/sandboxes#application-port)                                                                                                                      |
| metadata/list | `metadata` 过滤（AND）、`limit` 1–1000（0/省略为全部）、`X-Next-Token`、`X-Total-Running`、`state`/`template`/`startedAfter`/`order`；只操作当前 key 所属 Namespace 的沙箱                        | [列出沙箱](https://huaweicloud.github.io/devspace-devbox/api/sandboxes#list)                                                                                                                                  |
| 错误处理      | HTTP 400/401/403/404/409/426/429/500/502/503；错误 JSON；`X-Request-ID`；429 可能带 `Retry-After`；426 表示客户端版本低于门槛                                                                     | [错误处理](https://huaweicloud.github.io/devspace-devbox/api/#errors)                                                                                                                                         |
| 模板          | `GET /templates`；返回 `templateID`、别名、`buildID`、CPU/内存/磁盘、`envdVersion`；可用 `buildID` 固定环境                                                                                       | [模板 API](https://huaweicloud.github.io/devspace-devbox/api/templates)                                                                                                                                       |
| SDK           | Python/JS SDK；Go/Java 等直接走 HTTP；不需要配置 region/网关域名，使用响应中的完整 `envdUrl`                                                                                                      | [SDK 参考](https://huaweicloud.github.io/devspace-devbox/reference/sdk)                                                                                                                                       |
| 安全口径      | 不要关闭 TLS 校验；不要把 API Key/连接凭证写入日志、浏览器地址栏或公开仓库                                                                                                                        | 同上、[免责声明](https://huaweicloud.github.io/devspace-devbox/reference/disclaimer)                                                                                                                          |

## 3. 仍需平台确认

### P0：阻塞方案定稿

#### Q1. 专属 Namespace 与平台 Key

- **文档已明确**：API Key 对应 Namespace，key 决定沙箱归属，调用不传 Namespace；只操作当前 key 所属 Namespace 的沙箱。
- **仍需确认**：
  1. 能否给我们一个**专属 Namespace**（不与其他团队共用），test/prod 各一个？
  2. 该 Namespace 配一个平台 Key 是否够用？一个账号最多能创建多少个 Key/Namespace？
  3. Key 的权限范围：能否 list/delete 整个 Namespace 的沙箱？能否限制为只创建、不删除？
  4. Key 轮换：是否支持双 Key 并行？旧 Key 失效时间？
- **为什么问**：如果 Namespace 与其他团队共用，我们的 list 会看到别人的沙箱；专属 Namespace 是平台侧唯一的隔离边界。
- **影响**：业务层隔离设计、Key 管理、上线审批。

#### Q2. 容量与配额

- **文档已明确**：429 表示限流/运行配额/隧道配额；503 表示资源或依赖暂不可用；`tunnel_quota_exceeded` 需释放闲置沙箱/隧道；`X-Total-Running` 返回当前 Namespace 运行数；配额可能在账户内共享。
- **仍需确认**：
  1. 正式专属 Namespace 的并发沙箱容量（vCPU/内存/磁盘口径）。
  2. 每 Namespace/Key 的沙箱上限、并发创建 QPS、查询/删除 QPS、`tunnel_quota_exceeded` 的具体阈值。
  3. 暂停中的沙箱是否占用配额？是否计费？
  4. 容量不足时的错误码/`Retry-After`；扩容流程/提前量；是否与其他团队共享物理池。
  5. 是否需要我们预留容量/包年包月。
- **为什么问**：我们的使用模型是每个用户 1 台 ephemeral，需要按现网并发规划。
- **影响**：上线容量、配额、用户提示和成本。

#### Q3. 模板与 nginx

- **文档已明确**：`GET /templates` 可查模板、别名、`buildID`、资源规格、`envdVersion`；可以指定 `buildID` 固定环境；免责声明提到可创建自定义私有模板。
- **仍需确认**：
  1. 正式环境的模板清单；哪个模板预装 nginx？
  2. 如果 `default` 不含 nginx，能否新增一个预装 nginx + 常用构建工具的模板？
  3. 自定义私有模板的申请/构建流程、限制、更新策略。
  4. 模板 ID 是否在 test/prod 之间稳定；模板更新是否影响已创建沙箱；是否建议固定 `buildID`。
- **为什么问**：我们的部署链路需要 nginx；如果每次沙箱都 `apt install`，启动慢且不稳定。
- **影响**：部署路径、启动时间、用户体验。

#### Q4. 暂停保留期与恢复

- **文档已明确**：pause 保存内存与磁盘；暂停期间不消耗本次 timeout；resume 依赖原节点、快照和隧道；409 `tunnel_expired` 表示原隧道已过期、重复连接不会恢复原地址；409 `tunnel_validity_insufficient` 表示隧道剩余时间不足以覆盖请求时长 + 5 分钟余量。
- **文档存在不一致**：
  - [沙箱 API](https://huaweicloud.github.io/devspace-devbox/api/sandboxes) 写“Manager 不自动过期清理暂停记录”；
  - [免责声明](https://huaweicloud.github.io/devspace-devbox/reference/disclaimer) 写“暂停保留期当前为 24 小时”。
- **仍需确认**：
  1. 以哪个为准？暂停沙箱实际保留多久？24 小时后是自动删除还是不可恢复？
  2. 暂停期间是否占用配额/计费？
  3. `tunnel_expired` 后是否彻底无法恢复？有没有缓解办法（重建隧道/平台支持）？
  4. 应用端口 URL 在 pause/resume 后是否可能变化？我们是否应始终使用 resume 返回的最新地址与凭证？
- **为什么问**：我们做 ephemeral + pause/resume；保留期和恢复可靠性直接决定用户体验和回收策略。
- **影响**：回收任务、用户提示、配额。

#### Q5. EnvD Token 与数据面限制

- **文档已明确**：客户端可以用 `envdUrl` + `connectToken` 直连；`tokenExpiration` 是 Unix 秒；临近到期调用 connect 刷新；支持 PTY、命令、文件；ConnectRPC 单次/流式格式有文档；`connect` 支持 `resume:false` 只为运行中的沙箱准备凭证。
- **仍需确认**：
  1. `connectToken`/`envdAccessToken` 的最短/最长有效期；推荐提前多久刷新。
  2. 我们的服务端用平台 Key 调 connect（运行中沙箱用 `resume:false`）刷新 token，再把新 token 给客户端，这个模式是否支持？
  3. 数据面是否有 QPS、并发、单文件大小、命令输出大小限制？
  4. EnvD 版本兼容策略；客户端需要带什么 User-Agent/版本标识？
  5. resume 后旧 token/旧 `envdUrl` 是否立即失效？客户端必须使用 resume 返回的新值？
- **为什么问**：这是数据面方案的关键；我们需要在服务端和客户端之间安全地传递单沙箱 token。
- **影响**：数据面实现、刷新逻辑、稳定性。

#### Q6. API 版本、错误码与兼容

- **文档已明确**：HTTP 状态码、错误 JSON、`X-Request-ID`、`Retry-After`、426 升级；自定义客户端不要求伪装成 DevBox CLI/SDK。
- **仍需确认**：
  1. 是否有 API 版本 header/路径？正式环境的兼容/废弃策略和通知周期？
  2. 完整 error code 列表（create/connect/pause/resume/delete/list）及哪些可重试、哪些终态。
  3. 426 的最低客户端版本策略是否适用于我们自研客户端？我们需要带什么版本标识？
  4. 是否所有响应都带 `X-Request-ID`？如何用它查平台日志？
- **为什么问**：我们要做错误映射、重试、升级兼容。
- **影响**：适配器稳定性、运维。

### P1：影响实现细节

#### Q7. 应用端口

- **文档已明确**：URL 用 `tunnelId` + `envdUrl` 域名，把 `-49983` 换成 `-<port>`；默认公开；`allowPublicTraffic=false` 时应用端口需 `X-Access-Token: <envdAccessToken>`；生成地址不会改变访问权限。
- **仍需确认**：
  1. 端口范围；是否支持 WebSocket；是否支持多端口；只暴露预览端口是否可行。
  2. 生产环境 `allowPublicTraffic=false` 是否可用？测试环境曾返回 400 `network_policy_unsupported`。
  3. 是否支持自定义域名/固定域名；TLS 证书是否由平台负责？
  4. URL 在 pause/resume 后是否变化；是否有固定预览域名？
- **影响**：预览安全、用户提示。

#### Q8. metadata 与列表

- **文档已明确**：metadata 过滤（AND）、`limit` 1–1000、0/省略为全部、`X-Next-Token`、`X-Total-Running`；list 只操作当前 key 所属 Namespace。
- **仍需确认**：
  1. metadata key/value 长度/数量限制；多个 key 同时过滤是否受限制。
  2. metadata 是否对同 Namespace 的其他调用者可见？平台侧是否有创建者/归属字段？
  3. 是否只能靠 metadata 做归属过滤，还是平台会返回 `createdBy` 之类的字段？
  4. metadata 是否可修改/删除？
- **影响**：业务层归属校验、对账。

#### Q9. 隔离与审计

- **文档已明确**：API Key 对应 Namespace；数据面 token 是单沙箱；没有提到 per-sandbox 控制面 token。
- **仍需确认**：
  1. 专属 Namespace 是否是我们与平台之间唯一的隔离边界？平台是否还会按 Key 隔离？
  2. 是否有 per-sandbox 控制面 token，或平台侧审计能力（谁在何时 connect/delete）？
  3. 如果我们只有一个平台 Key，平台侧能否区分“我们的服务”和“我们的用户”？是否需要我们额外传标识？
- **影响**：安全模型、审计。

#### Q10. 可观测与事件

- **文档已明确**：`X-Request-ID`、`Retry-After`、错误 JSON；没有事件/回调说明。
- **仍需确认**：
  1. 是否有沙箱状态变更事件/回调/webhook，还是只能轮询 list/get？
  2. 是否有平台侧审计日志、指标、告警接口？
  3. 请求 ID 的保留时间和查询入口。
- **影响**：运维、排障、对账。

#### Q11. 网络与环境

- **文档已明确**：生产入口 `https://devbox.developer.myhuaweicloud.com`；其他环境用 `DEVBOX_API_URL`；使用 HTTPS 并保留证书校验；使用响应中的完整 `envdUrl`，无需配置 region/网关域名。
- **仍需确认**：
  1. 生产/测试环境的 Manager API 和 DNS；是否需要内网 endpoint/固定 IP/白名单？
  2. 环境是否只由 API Key/URL 区分？沙箱所在 region/site 由什么决定？
  3. 测试环境公网 DNS 曾指向另一个网关（我们用了 `DEVBOX_GATEWAY_IP` 覆盖）；生产是否还有类似情况？
  4. 我们的服务到平台的网络要求（公网/内网/VPN）。
- **影响**：部署、连通性、测试方法。

### P2：运营和成本

#### Q12. 配额、计费与数据保留

- **文档已明确**：免责声明提到“免费配额”；最长 24 小时；暂停保留期当前 24 小时；不构成持久化存储；AS IS/AS AVAILABLE。
- **仍需确认**：
  1. 免费配额/计费单位/账单归属；暂停是否计费。
  2. 数据保留/删除策略；删除后是否可恢复。
  3. 合规认证/数据处理要求；API Key 保管/轮换要求。
- **影响**：成本模型、合规审批。

#### Q13. 支持与升级

- **文档已明确**：AS IS/AS AVAILABLE，不承诺服务不间断；426 表示客户端版本低于门槛；问题排查需提供 SDK 版本、错误码、请求 ID。
- **仍需确认**：
  1. 正式支持渠道/响应流程/SLA（或明确无 SLA）。
  2. 版本升级/废弃通知周期；test/prod 同步策略。
- **影响**：维护计划。

## 4. 文档内部不一致与未说明项（请优先确认）

| 项                | 文档现状                                                                                  | 需要确认                                            |
| ----------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 暂停记录保留期    | API 文档说 Manager 不自动过期；免责声明说暂停保留期当前 24 小时                           | 以哪个为准？实际保留多久？                          |
| 私有应用端口      | API 文档说 `allowPublicTraffic=false` 可用；测试环境返回 400 `network_policy_unsupported` | 生产是否可用？如何鉴权？                            |
| `default` 模板    | 文档未说明是否预装 nginx                                                                  | 生产 `default` 是否含 nginx？如不含，提供哪个模板？ |
| EnvD Token 有效期 | 文档只给 `tokenExpiration`，没有固定 TTL                                                  | 最短/最长有效期？推荐刷新提前量？                   |
| 自定义私有模板    | 免责声明提到可创建，但没有流程                                                            | 申请/构建/更新流程？                                |
| 计费/配额         | 文档提到免费配额和 429，但没有数字                                                        | 正式配额/计费口径？                                 |

## 5. 我们计划使用的 API 调用示例

仅用于说明需求，不含真实 Key。

### 创建

```http
POST /sandboxes
X-API-Key: <platform key>
Content-Type: application/json

{
  "templateID": "<ephemeral template>",
  "timeout": 3600,
  "metadata": {
    "devkit_tenant": "<opaque tenant id>",
    "devkit_domain": "<opaque domain id>",
    "devkit_key_id": "<key id>"
  },
  "lifecycle": { "onTimeout": "kill" }
}
```

### 连接

```http
POST /sandboxes/{id}/connect
X-API-Key: <platform key>
```

我们期望响应包含：`envdUrl`、`tunnelId`、`connectToken`、`envdAccessToken`、`tokenExpiration`、`state`。

### 列表（按租户过滤）

```http
GET /sandboxes?metadata=devkit_tenant=<opaque tenant id>&limit=100
X-API-Key: <platform key>
```

### 暂停/恢复/删除

```http
POST /sandboxes/{id}/pause
POST /sandboxes/{id}/resume
DELETE /sandboxes/{id}
X-API-Key: <platform key>
```

## 6. 回复模板

请逐条填写；没有结论的可以写“待确认”。

| 编号                       | 平台结论 | 备注/文档链接 |
| -------------------------- | -------- | ------------- |
| Q1 专属 Namespace 与 Key   |          |               |
| Q2 容量与配额              |          |               |
| Q3 模板与 nginx            |          |               |
| Q4 暂停保留期与恢复        |          |               |
| Q5 EnvD Token 与数据面限制 |          |               |
| Q6 API 版本与错误码        |          |               |
| Q7 应用端口                |          |               |
| Q8 metadata 与列表         |          |               |
| Q9 隔离与审计              |          |               |
| Q10 可观测与事件           |          |               |
| Q11 网络与环境             |          |               |
| Q12 配额、计费与数据保留   |          |               |
| Q13 支持与升级             |          |               |

## 7. 如果暂时不能全部确认

请先告诉我们：

1. 哪些是 **P0 阻塞项**，哪些可以先按文档行为开发。
2. 文档内部不一致的项（尤其是暂停保留期、私有应用端口）以哪个为准。
3. 是否有正式的接口文档、SDK、错误码表或对接联系人。

我们会根据平台结论调整方案，但不会把平台 Key、最终用户 AK/SK 或沙箱访问令牌暴露给客户端。
