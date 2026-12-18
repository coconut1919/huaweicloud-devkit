# DevBox P0 验证报告

日期：2026-11-23
环境：DevBox 测试管理面（`DEVBOX_API_URL`，华为云 WAF/ELB 后）
模板：`default`（`tpl-devbox-base-test`，2C1G，10GB，aarch64，envd v0.1.7）

## 结论

DevBox 可以直接作为沙箱底座：

- 原生 API 与 E2B 兼容接口同时可用；
- create/list/connect、EnvD 命令/文件、应用端口、pause/resume、set_timeout/refresh、delete 均验证通过；
- 应用端口原生格式与 E2B 格式都可用；
- 租户隔离需要业务层自己做：DevBox 的 list 默认返回当前 Namespace 的全部沙箱，必须按 metadata 过滤并在每次操作校验归属；
- 测试环境的应用端口不支持 `network.allow_public_traffic=false`（返回 400 `network_policy_unsupported`），预览默认公开；如需私密预览，必须由我们的数据面代理加鉴权；
- 测试环境必须使用 `DEVBOX_GATEWAY_IP` 覆盖网关 DNS，否则会命中另一个网关并返回 401/410。

## 已验证能力

| 能力          | 原生 API                                | E2B 兼容接口                                     |
| ------------- | --------------------------------------- | ------------------------------------------------ |
| 创建          | `POST /sandboxes` 201                   | `POST /v2/sandboxes` 201                         |
| 列表          | `GET /sandboxes` 200，返回 UUID         | `GET /v2/sandboxes` 200，返回 tunnelId 别名      |
| 单沙箱        | `GET /sandboxes/{uuid 或 alias}` 200    | `POST /v2/sandboxes/{alias}/connect` 200         |
| 删除          | `DELETE /sandboxes/{uuid 或 alias}` 204 | `DELETE /v2/sandboxes/{alias}` 404，需走原生路径 |
| metadata 过滤 | 支持                                    | 支持                                             |
| 分页/运行数   | `X-Next-Token`、`X-Total-Running`       | 同左                                             |

### 创建响应关键字段

```json
{
  "sandboxID": "<uuid 或 tunnelId 别名>",
  "templateID": "tpl-devbox-base-test",
  "state": "running",
  "startedAt": "...",
  "endAt": "...",
  "cpuCount": 2,
  "memoryMB": 1024,
  "diskSizeMB": 10240,
  "metadata": { "devkit_tenant": "..." },
  "lifecycle": { "onTimeout": "kill", "autoResume": false },
  "domain": "https://<tunnelId>-49983.devbox-s2.hwtunnel.com",
  "tunnelId": "<8 位别名>",
  "envdUrl": "https://<tunnelId>-49983.devbox-s2.hwtunnel.com",
  "envdVersion": "v0.1.7"
}
```

- 原生创建返回 `sandboxID` = UUID，`tunnelId` = 8 位别名。
- E2B 创建返回 `sandboxID` = `tunnelId` 别名，`domain` = 基础域名（无 scheme）。
- 原生 list 返回 UUID；E2B list 返回别名。**同一个沙箱有两套 ID**，业务层必须同时保存。

### EnvD / 命令 / 文件

- `commands.run("echo ... && uname -srm && id -un")`：
  - exit 0
  - `Linux 6.6.157 aarch64`
  - `root`
- `files.write/read` 正常，重启/暂停恢复后文件仍在。
- `envd.health()` 返回 `v0.1.7`。
- 注意：创建响应 `envdVersion=v0.1.7`，GET/list 返回 `envdVersion=0.4.0`，不一致；不要把它当作单一权威值。

### 应用端口

两种格式都可用（通过测试网关 IP + SNI）：

| 格式 | 示例                                                   | 结果 |
| ---- | ------------------------------------------------------ | ---- |
| 原生 | `https://<tunnelId>-3000.devbox-s2.hwtunnel.com`       | 200  |
| E2B  | `https://3000-<sandboxID 别名>.devbox-s2.hwtunnel.com` | 200  |

- 公网 wildcard DNS 在测试环境解析到另一个网关，直接访问会返回 401/410；使用 `DEVBOX_GATEWAY_IP` 覆盖后正常。
- 网关响应头：`X-Devbridge-Error-Origin: gateway`、`X-Served-By: tunnels-devbox-s2`，与 DevBridge 同一套 tunnel 底座。
- `network.allow_public_traffic=false` 在测试环境返回 400 `network_policy_unsupported`；预览默认公开。

### 生命周期

- `pause()`：状态变为 `paused`，`endAt` 更新为暂停完成时间。
- `Sandbox.connect()`：恢复同一沙箱，`startedAt/endAt` 重新计算，`envdUrl` 不变，文件保留；暂停前启动的 HTTP 服务在恢复后仍可访问。
- `set_timeout(180)` / `refresh(300)` 生效，`endAt` 更新。
- `kill()` 返回 true；`DELETE` 返回 204；清理后 `X-Total-Running=0`。

### 租户隔离

- 不带 metadata 的 list 返回当前 Namespace 下全部沙箱（原生 + E2B 创建都包含）。
- `metadata=devkit_tenant=p0-a` 过滤在原生和 E2B list 都生效。
- 原生 list 过滤返回 UUID；E2B list 过滤返回别名。
- **DevBox 不做租户隔离**，业务层必须：
  - 创建时写 `metadata.devkit_tenant`；
  - 列表时按 metadata 过滤；
  - connect/exec/files/delete 每次校验“该沙箱属于当前租户”。

## 对 P1 的硬性要求

1. **Provider adapter 同时保存** `backend_uuid`、`tunnel_id`、`public_sandbox_id`，不能只依赖一种 ID。
2. **E2B facade 的 delete 走原生路径**（`/sandboxes/{id}`），不能直接 `/v2/sandboxes/{id}`。
3. **E2B facade 返回我们自己的域名和 public ID**，不把 `devbox-s2.hwtunnel.com` 暴露给客户端。
4. **网关 IP 覆盖必须可配置**：测试环境用 `DEVBOX_GATEWAY_IP`，生产环境用平台 DNS；adapter/代理要支持两种。
5. **预览默认公开**；私密预览由我们的数据面代理加鉴权，不能依赖 DevBox 的 `allow_public_traffic`（测试环境不支持）。
6. **EnvD v1 直连 `envdUrl`**；P2 再评估是否代理 ConnectRPC。
7. **`envdVersion` 不作为能力判断依据**，以实际接口行为为准。

## 遗留/待确认

- `autoPause`/`autoResume` 未做超时实测；P1 验证。
- 429、`tunnel_quota_exceeded`、最大 24h、暂停记录保留策略未实测。
- 官方 `e2b` SDK 对本环境的兼容性只验证了 `/v2` 原始接口和 URL 格式，P1 用 SDK 再跑一次。
- 生产环境是否支持 `allow_public_traffic=false`，需平台确认。
- 测试 API Key 仅用于 P0；结束后应轮换，不写入仓库。

## P1 首批任务

1. Key 服务（AK/SK → sandbox key）+ 租户表。
2. Provider 接口 + DevBox adapter（原生 API）。
3. 原生 facade/工具接线（connect/exec/files/upload/deploy/expose/pause/kill）。
4. devkit 单账号 E2E：create → deploy nginx → preview → exec → pause → kill。
5. 双租户隔离测试 + 清理脚本。
6. 旧 DevStation 路径 `HW_SANDBOX_BACKEND=legacy` 保留。
