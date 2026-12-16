# Local Gateway — Sepia WASM 插件

`local-gateway` 是一个独立的 Sepia WASM 插件：在 Sepia 云端管理本地 Magpie 节点（节点 ID、名称、在线状态与一次性节点令牌），把节点绑定为 Sepia 的插件供应商，并由 Sepia 宿主通过 `sepia-session-v1` 反向 WebSocket 会话访问本地 Magpie。

需要支持 `session` 权限的 Sepia 网关。原先发布的 0.2.20 版本无法直接安装。宿主保存加密的令牌摘要，处理连接、推理和流式响应。反向代理需保留 Host、Authorization、WebSocket 升级和子协议头。

## 目录

```
manifest.json         插件清单（events / permissions / ui / config_schema）
src/lib.rs            WASM 插件实现（no_std；SDK git rev 固定，本地用 .cargo/config.toml 覆盖到 ../Sepia/backend/plugin-sdk）
ui/index.html         沙箱化插件界面（单文件，适配明暗与手机）
tests/plugin.test.mjs 直接加载 plugin.wasm 的定向测试
package.mjs           打包为 stored ZIP 的构建脚本
local-gateway.zip     可安装的插件包
```

## 构建与打包

安装 Rust 的 `wasm32-unknown-unknown` 目标和 Node.js。`Cargo.toml` 固定 SDK 的 Git 版本。首次构建需要联网获取依赖。

```sh
cargo build --target wasm32-unknown-unknown --release --locked
node package.mjs
```

生成 `local-gateway.zip`（含 `manifest.json`、`plugin.wasm`、`ui/index.html`）。

安装：在 Sepia 的 Plugins 页面上传 `local-gateway.zip` 并启用。插件启用后，从插件界面管理节点。

## 定向测试

```sh
node --test tests/plugin.test.mjs
```

测试用 Node 的 `WebAssembly` 直接加载 `target/wasm32-unknown-unknown/release/local_gateway.wasm`，模拟 `env.host_call` 的 `kv` 与 `session.*` 能力，覆盖：

- 清单字段与 ZIP 内容；
- `list` 的实时状态合并、`origin` 与可选 `url_prefix` 的地址生成；
- `create` 的 ID 校验、禁止重复、令牌不落 kv、失败回滚；
- `rename` / `rotate` / `delete` 与失败路径；
- `provider.models` / `provider.fetch` 的节点校验与 `{session}` / `{error}` 返回；
- 节点数量上限拒绝创建且不请求令牌；
- 已创建但尚未连接的节点显示为离线。

配套 Magpie 连接器项目中的 `smoke/sepia.mjs` 可以启动隔离网关验证两个插件、故障转移和 SSE。

## 插件清单

- **id**：`local-gateway`
- **events**：`http.rpc`、`provider.models`、`provider.fetch`
- **permissions**：`kv`、`rpc:read`、`rpc:write`、`provider`、`session`
- **config_schema**：`url_prefix`（可选字符串，例如 `/sepia`；用于反向代理部署在子路径时生成连接地址，留空为根路径）
- **ui**：`index.html`，标题“本地网关”

## 节点与令牌

- **节点 ID**：由界面使用 `crypto.getRandomValues(new Uint8Array(16))` 生成，转成 32 位小写十六进制。插件拒绝缺失、格式非法或已存在的 ID，禁止重名 ID。
- **节点令牌**：格式为 `<32 位小写 hex 节点 ID>.<64 位小写 hex>`，只能由宿主 `session.issue` 生成。插件从不写入 kv、日志或 UI 状态存储；界面只在创建或轮换成功后显示一次，之后云端不会再显示。
- **元数据存储**：仅保存 `{"id","name"}` 数组于插件 kv 的 `nodes.v1`，不包含令牌；最多 64 个节点（约几 KB，远低于宿主输入/响应上限）。
- **轮换**：`rotate` 对同一节点再次调用 `session.issue {id}`，宿主生成新令牌并踢掉旧连接。
- **删除**：先调用 `session.revoke {id}` 使令牌失效，再删除 kv 元数据；撤销失败时保留元数据。
- **在线状态**：以宿主 `session.list` 返回为准；离线节点默认 `online:false`、`connected_at:null`、`latency_ms:null`、`in_flight:0`、`max_concurrency:0`。插件不订阅连接/断开通知事件，避免无逻辑的空处理。
- **节点数量上限**：最多 64 个节点，创建时会先检查上限，避免插件 kv 元数据无限增长。

## RPC 接口（`http.rpc`）

宿主注入的 `payload` 为 `{ path, body, origin }`，其中 `origin` 例如 `https://domain`。所有响应错误使用 `{ "error": "message" }`。

| path | 请求 body | 成功响应 | 说明 |
| --- | --- | --- | --- |
| `list` | `{}` | 见下方 | 读取 kv 节点并合并 `session.list` 实时状态 |
| `create` | `{ id, name }` | `{ token }` | 校验 ID/名称和重名，调用 `session.issue {id}`，保存元数据；`kv.set` 失败时调用 `session.revoke` 回滚 |
| `rename` | `{ id, name }` | `{ id, name }` | 只修改节点名称 |
| `rotate` | `{ id }` | `{ token }` | 调用 `session.issue {id}` 生成新令牌并踢掉旧连接 |
| `delete` | `{ id }` | `{ ok: true, id }` | 调用 `session.revoke {id}` 后删除节点 |

`list` 成功响应字段：

```json
{
  "nodes": [
    {
      "id": "32 位小写 hex",
      "name": "节点名称",
      "online": true,
      "connected_at": "2026-12-17T10:00:00Z",
      "latency_ms": 17,
      "in_flight": 0,
      "max_concurrency": 4
    }
  ],
  "origin": "https://domain",
  "url_prefix": "",
  "connect_path": "/plugins/local-gateway/connect",
  "connect_url": "wss://domain/plugins/local-gateway/connect",
  "protocol": "sepia-session-v1"
}
```

- 离线节点：`online:false`，`connected_at:null`，`latency_ms:null`，`in_flight:0`，`max_concurrency:0`。
- `connect_url` 由 `origin` 转换（`https://`→`wss://`，`http://`→`ws://`）后拼接 `url_prefix` 与 `/plugins/local-gateway/connect`；`origin` 缺失或非法时为空字符串。
- `url_prefix` 为规范化后的部署前缀（无前缀为空字符串）。

## 供应商钩子

`provider.models` 与 `provider.fetch` 的输入 `payload.secret` 是供应商 API Key，即**节点 ID**（不是节点令牌，也不是 Magpie API Key）。

- 节点存在且 ID 合法：返回 `{ "session": "<节点 ID>" }`。
- 节点不存在或 secret 缺失/非法：返回 `{ "error": "..." }`。

宿主拿到 `{session}` 后负责实际请求、流式转发和失败处理。插件不在这些钩子中调用 `session.issue`、`session.revoke` 或发起任何 HTTP 请求。

## 在 Sepia 中绑定

1. 在插件界面填写节点名称，点击「创建并生成令牌」。立即复制节点令牌，关闭后无法再次查看。
2. 在本机 Magpie 安装连接器，填写插件页面提供的 WSS 地址、完整节点令牌、本机 Magpie 网关密钥及共享模型列表。确认请求连接并重启 Magpie。
3. 在节点列表确认在线，复制节点 ID。添加 Sepia 供应商，连接方式选择 Local Gateway，地址保留 `plugin://local-gateway`，**API Key 填节点 ID**。
4. 选择 OpenAI Chat、Responses 或 Anthropic，获取模型并保存。推理测试会调用实际模型。将供应商加入路由即可对外提供服务。

## 云端连接协议

- 连接地址：`wss://<云端域名>[/<部署前缀>]/plugins/local-gateway/connect`（本地 HTTP 调试对应 `ws://`）。
- 子协议：`sepia-session-v1`。
- 鉴权：`Authorization: Bearer <节点令牌>`，令牌格式为 `<32 位小写 hex 节点 ID>.<64 位小写 hex>`。
- 帧格式、帧类型、上限与心跳语义与 `../octopus-to-magpie-connect/src/transport.mjs` 和 `protocol.mjs` 保持一致，仅 WebSocket 子协议改为 `sepia-session-v1`。该连接器/协议由宿主侧实现，插件只维护节点元数据并委托宿主签发/撤销会话。

## 宿主能力使用

- `kv.get` / `kv.set`（`kv` 权限）：读写 `nodes.v1`。
- `session.issue {id}`：仅在 `http.rpc` 的 `create` / `rotate` 中调用，生成或轮换令牌。
- `session.revoke {id}`：仅在 `http.rpc` 的 `delete`（及 `create` 的 kv 写入失败回滚）中调用。
- `session.list {}`：仅在 `http.rpc` 的 `list` 中调用，读取在线实时状态。
- 不请求 `http`、`secret`、`log`、`admin` 或 relay 权限；不访问 Sepia 主仓库。

## 界面说明

- 单文件 HTML，适配浅色/深色与窄屏。
- 节点名、节点 ID 等所有动态内容用 `textContent` 渲染，避免 XSS；不使用 `localStorage`、`sessionStorage` 或 `indexedDB`。
- 无 `window.confirm`/`alert`（沙箱 iframe 不允许弹窗）；轮换和删除使用页面内二次点击确认。
- 复制按钮在剪贴板 API 不可用时回退到选区复制，并始终保留只读输入框供手动复制。
- 每 3 秒在页面可见时刷新 `list` 实时状态；编辑名称期间暂停重绘，避免打断输入。
