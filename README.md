# agent-web-core

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

`TidaltoLabs/agent-kit` 的 **L1 前端框架无关无头（Headless）SDK**，专注提供 SSE 通信传输、断网自动续流检查点、12 态纯函数回合归约器、多轮会话控制器、HITL 表单修订防御与异步任务看板状态管理；**不包含任何 UI 组件库绑定（Vue / React / Svelte 均可零成本接入）**。

## 内部结构与发包清单

```mermaid
flowchart LR
    Prot["@tidaltolabs/agent-protocol@1.0.0-beta.8"]
    Client["@tidaltolabs/agent-client@1.0.0-beta.8 (SSE 传输 + 断线重连 + REST)"]
    State["@tidaltolabs/agent-state@1.0.0-beta.8 (12 态归约 + Session + TaskBoard + HITL Form)"]
    Demo["任意宿主 UI (Vue / React / agent-web-demo)"]

    Prot --> Client
    Prot --> State
    Client --> State
    State --> Demo
```

| 子包 | 当前版本 | 路径 | 职责摘要 |
|---|---|---|---|
| **`@tidaltolabs/agent-client`** | `1.0.0-beta.8` | [packages/agent-client](packages/agent-client/README.md) | 增量 SSE 解析、401 续期重放、`?afterSeq=` 指数退避续流、会话 CRUD、活跃运行恢复与审计/产物接口 |
| **`@tidaltolabs/agent-state`** | `1.0.0-beta.8` | [packages/agent-state](packages/agent-state/README.md) | 19 类事件归约器（`reduceTurnFrame`）、`hydrateTurnState`、`TurnController`、`ConversationSessionController`、`TaskBoardController`、`hitl-form`、`audit-steps`、`createFrameBatcher` |

## 安装

```bash
# 推荐一次性安装完整无头 SDK（精确对齐 beta.8）
pnpm add @tidaltolabs/agent-protocol@1.0.0-beta.8 @tidaltolabs/agent-client@1.0.0-beta.8 @tidaltolabs/agent-state@1.0.0-beta.8

# 或跟随 npm beta dist-tag
pnpm add @tidaltolabs/agent-protocol@beta @tidaltolabs/agent-client@beta @tidaltolabs/agent-state@beta
```

## 文档导航

| 文档 | 内容摘要 | 适用读者 |
|---|---|---|
| [`@tidaltolabs/agent-client` 子包说明](packages/agent-client/README.md) | 客户端配置、两步/直连流式与 16 端点映射快速入门 | 接入通信与认证的研发 |
| [`@tidaltolabs/agent-state` 子包说明](packages/agent-state/README.md) | 无头控制器、微批刷帧、HITL 防死锁与子代理步骤归组概览 | 前端状态管理研发 |
| [使用指南](docs/guide.md) | Vue 3 / React 接入示例、F5 冷刷新恢复、HITL 多轮修订与性能防抖最佳实践 | 业务前端研发 |
| [完整 API 与参数参考](docs/api-reference.md) | 两个子包全部公开类、接口、函数参数默认值与错误码表 | 深度集成研发 |
| [跨仓对接契约](docs/integration.md) | 与 `agent-runtime`、`agent-protocol` 及 `agent-plugins`（HITL/Audit/Artifacts）对接契约 | 全栈工程团队 |

## 本地验证

```bash
pnpm install --frozen-lockfile
pnpm run verify
```

## 开源协议

[Apache-2.0](LICENSE)
