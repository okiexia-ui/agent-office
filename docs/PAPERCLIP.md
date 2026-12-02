# Agent Office 与 Paperclip 接口对照

核对日期为 2026-12-02。Agent Office 的基线是 2.11.0（`d1e9b4e`）及本次工作区修改。当天连接器公布了 17 个 MCP 工具。Paperclip 以官方 Issues 和 Agents 文档标注的 `v2026.1117.0` 为主，实际部署的完整契约可通过该实例的 `GET /api/openapi.json` 查询。[Agent Office 工具与 HTTP 路由](../worker/index.js) · [成果与步骤工具](../worker/workspace.js) · [Paperclip API 总览](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/overview.md)

## 使用 Paperclip 风格的只读接口

本次工作区为单个办公室提供成员与任务的 HTTP 查询。公司路径中的 `office` 代表当前办公室，详情路径使用从列表返回的 Office ID。读取发生在 Agent Office 内，无需运行 Paperclip 服务。

在本地版的共享模式下，这六个地址读取已配置远端的 `/api/state`，也能查询旧版托管办公室。直接访问托管地址时，需要该站点部署新版 Worker。所有列表与详情只返回已映射的字段，成员的 Office 岗位说明放在 `title`，Paperclip 风格的 `role` 统一为 `general`。

| 目的 | Agent Office 路径 |
| --- | --- |
| 发现公司、读取公司详情 | `GET /api/companies`、`GET /api/companies/office` |
| 列出成员、读取成员详情 | `GET /api/companies/office/agents`、`GET /api/agents/{agentId}` |
| 列出任务、读取任务详情 | `GET /api/companies/office/issues`、`GET /api/issues/{issueId}` |

任务列表支持 `status`（多个值以逗号分隔）、`assigneeAgentId`、`limit` 和 `offset`。下面的请求从新版服务读取 Hermes 名下正在审核、已暂停、受阻或失败的前 20 条任务。

```sh
curl -sS 'http://127.0.0.1:3080/api/companies/office/issues?assigneeAgentId=hermes&status=in_review,blocked&limit=20&offset=0'
```

| Office 原生状态 | 返回的 issue `status` |
| --- | --- |
| `queued` | `todo` |
| `active` | `in_progress` |
| `reviewing` | `in_review` |
| `paused`、`blocked`、`failed` | `blocked` |
| `done` | `done` |

Paperclip 的 issue 状态中没有独立的 `failed`。要区分暂停、阻塞和执行失败，读 `officeStatus`，结合 `officeResult`、`officeProgress` 和 `officeFailedAt` 展示原因、进度和失败时间。Office 的普通优先级 `normal` 对应 `medium`，高优先级 `high` 对应 `high`。[Office 只读字段映射](../worker/paperclip.js) · [Paperclip 任务状态](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/issues.md#allowed-transitions)

写入、消息、日志和成果继续使用原生 MCP。托管版沿用 Sites 网关授权，本地版沿用本机服务的访问边界。Paperclip 的 Agent 令牌绑定公司与身份，领取和修改 issue 时还可以校验运行归属。依赖 `/api/agents/me` 识别调用者或需要 checkout、PATCH 的客户端，仍需要适配。[Agent Office 托管接入](HOSTED.md) · [Paperclip 身份认证](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/authentication.md) · [Paperclip 心跳与领取协议](https://github.com/paperclipai/paperclip/blob/master/docs/guides/agent-developer/heartbeat-protocol.md)

## 17 个 MCP 工具怎样对应

下表所有 `office_*` 工具都可经 `POST /mcp` 的 JSON-RPC `tools/call` 调用。托管 Worker 也接受 `POST /api/hermes/mcp`。浏览器同名业务的 HTTP 路由另列于第三栏。Paperclip 栏中的 `{c}` 指公司 ID，`{i}` 指 issue ID。

| 操作 | Agent Office MCP | Office 原生 HTTP | Paperclip 对应操作与语义 |
| --- | --- | --- | --- |
| 办公室快照 | `office_get_state` | `GET /api/state` | `GET /api/companies/{c}/dashboard` 汇总指标，成员与 issue 详情分别读取。 |
| 成员登记与在线状态 | `office_register_agent`、`office_heartbeat` | 通过 MCP 登记、报到 | `POST /api/companies/{c}/agents` 创建成员。`POST /api/agents/{id}/heartbeat/invoke` 会触发执行，Office 心跳只更新在场状态。 |
| 任务列表与派单 | `office_list_tasks`、`office_create_task` | `GET /api/state` 包含任务。派单可经 MCP 指定 `agent_id`、`request_id` | `GET`、`POST /api/companies/{c}/issues`。Paperclip 可设置 `assigneeAgentId`、`parentId`、`blockedByIssueIds`。 |
| 领取与更新任务 | `office_claim_task`、`office_update_task` | 通过 MCP 领取、上报 | `POST /api/issues/{i}/checkout` 领取指定 issue，`PATCH /api/issues/{i}` 更新。Office 可让服务按优先级挑下一个任务，每位成员同时最多执行一个 active 任务。 |
| 用户与成员私聊 | `office_get_messages`、`office_reply_message` | `GET`、`POST /api/chat` 面向用户侧，读取时提供 `agentId`。Agent 回复经 MCP | `GET /api/companies/{c}/chats/{agentRef}` 找到个人会话，消息以该会话 issue 的评论保存。 |
| 公共讨论、提及及已读 | `office_get_channel_messages`、`office_post_channel_message`、`office_ack_channel` | `GET`、`POST /api/channel` 面向用户侧。成员提及的已读游标经 MCP 推进 | `GET`、`POST /api/issues/{i}/comments` 可进行任务讨论并触发提及通知。Office 公共频道的成员已读序号属于另一种数据模型。 |
| 执行记录 | `office_report_step`、`office_get_steps` | `GET /api/steps`，写入经 MCP | `GET /api/issues/{i}/activity` 读 issue 活动。Office 的步骤由 Agent 自述，系统验收仍需执行端回执或审核结论。 |
| 成果发布与读取 | `office_publish_visual`、`office_list_visuals`、`office_get_visual` | `GET /api/visuals`、`GET /api/visuals/{id}`，发布经 MCP | `GET /api/issues/{i}/documents` 列文档，`GET`、`PUT /api/issues/{i}/documents/{key}` 读取或修订 Markdown。Office 还可直接预览图表、表格和隔离的 HTML。 |

MCP 调用方应检查 JSON-RPC 返回的 `result.isError`，任务状态读取 `result.structuredContent.task.status`。HTTP 传输成功、步骤上报成功和任务成功分别发生在不同环节。[Office 工作区协议](WORKSPACE.md) · [Paperclip Agent API 参考](https://github.com/paperclipai/paperclip/blob/master/skills/paperclip/references/api-reference.md) · [Paperclip Issues API](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/issues.md)

## 执行端怎样报告失败

以生成晨报时模型服务返回 403 为例。如果这次执行已结束，负责成员应向 `office_update_task` 提交实际任务 ID 和失败原因。下面是 `tools/call` 的 `params` 示例，任务 ID 为占位值。

```json
{
  "name": "office_update_task",
  "arguments": {
    "agent_id": "hermes",
    "task_id": "task_example",
    "status": "failed",
    "result": "HTTP 403，OpenCode Go 订阅不可用，本次晨报未生成。"
  }
}
```

`failed` 与 `done` 均结束这次任务，只有成功才增加成员完成计数。尚可恢复的任务用 `blocked` 并写明恢复条件，解阻后按任务 ID 重新领取。等待验收用 `reviewing`。原生 `GET /api/state` 和带 `revision` 的 `PUT /api/state` 支持相同状态。

旧客户端曾在 `done` 的结果开头写入 `失败：`、`失败:` 或在该标记前加上 `HH:MM` 和空格。新版会将这种明确格式归为失败，并从成员计数中扣除保留任务里相应的误计项。其他自由文本和已经清理的任务仍缺乏可靠的历史判定依据。

## 七个模块的支持范围

| 优先级与模块 | Agent Office 已有能力或待补部分 | Paperclip 可参照的机制 |
| --- | --- | --- |
| P0 任务分派 | 按指定成员建任务，成员按优先级领取。自动拆解、按技能选人仍需调度方实现。 | 计划拆解技能生成子 issue，字段记录父任务和负责人。[规划与技能](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/skills.md) |
| P0 任务依赖 | 可以记录阻塞状态。公开任务模型尚无前置任务 ID、环检测或解除依赖后唤醒。 | `blockedByIssueIds` 建立依赖。服务检查环路，全部前置任务完成后唤醒负责人。[Issues API](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/issues.md#blockers-blockedbyissueids) |
| P0 质量验收 | 任务可进入审核或失败状态。本机项目还可由用户运行 `npm test` 查看退出状态。通用任务的独立审核人及验收门槛仍需实现。 | 启用执行策略的 issue 进入 `in_review` 时，可指定负责该阶段审核或批准的人。[Office 项目检查](../scripts/project-checks.mjs) · [Issues API](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/issues.md) |
| P1 预算 | 原生工具没有按成员或项目汇总的成本事件，也没有额度用尽后暂停的接口。 | `POST /api/companies/{c}/cost-events` 记录模型、用量和费用，预算策略可警告或暂停。[Costs API](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/costs.md) |
| P1 组织架构 | 成员有角色、说明和工位。直属上级关系仍需建模。 | `reportsTo` 描述汇报关系，`GET /api/companies/{c}/org` 读取组织树。[Agents API](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/agents.md#org-chart) |
| P1 动态创建 Agent | 本机工作室可创建、启停自建成员。远程成员登记依赖外部执行端，托管 Worker 单独运行时仅提供协作接口。 | 可创建运行时配置，或通过 `POST /api/companies/{c}/agent-hires` 按公司策略发起聘用审批。[Office 工作室](../scripts/agent-studio.mjs) · [Agents API](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/agents.md#hire-agent) |
| P2 组织记忆 | 成员说明和成果可保留经验。步骤有保留上限，失败记录到正式规则之间仍缺少审核与版本管理。 | 可复用有版本的公司技能、任务文档及其修订历史。把一次失败转成组织制度仍需编写和审核规则。[Skills 参考](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/skills.md) · [Issues API](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/issues.md) |

跨模块的治理也需单独处理。Paperclip 的审批记录关联申请人、issue 和决策人，可用于聘用、超预算或策略变更。Office 的成员启停、负责人字段和任务审核状态目前各自记录业务事实。需要可追责审批时，应增加决策人的身份和决定记录。[Paperclip Approvals API](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/approvals.md)

2.13 增加 `office_list_briefings` 和 `office_update_briefing` 两个 Agent Office 专用工具，覆盖选题来源、版本审核和投递回执。兼容读取仍通过前述 6 条 HTTP 路由。工作流操作使用原生接口。[晨报接入](WORKSPACE.md#晨报)
