# 第 3 轮：统一任务记录、任务归档与检索

## 统一任务记录（`scripts/task-record.mjs`）

私聊、看板、Coordinator 和团队编程使用同一份任务记录，以看板任务编号（`task_<请求编号>`）为键。`normalizeTaskRecord` 把看板卡片、归档行或 Coordinator 节点统一成下面的字段，其他模块按这些名字读写，不另行定义：

| 字段 | 含义 |
| --- | --- |
| `goal` | 任务要达成的目标（看板卡片存在 `description`） |
| `preconditions` / `deps` | 开工前须满足的条件 / 须先完成的任务编号 |
| `owner` | 负责成员（看板 `agentId`） |
| `acceptance` | 验收标准 |
| `budget` | `{tokens, seconds}`，没有上限时为 `null` |
| `attempts` / `artifactVersion` | 已开始的尝试次数 / 最新交付成果的版本 |
| `status` | `queued`、`active`、`paused`、`reviewing`、`blocked`、`done`、`failed`、`cancelled` |
| `source` | `private_chat`、`board`、`coordinator`、`coding` |

`office_create_task` 新增可选参数 `source`；没有填写时按请求编号推断（`hf_msg_` 为私聊，`coord_` 为 Coordinator）。

## 归档

- 看板仍然最多 200 张卡片。每次写入办公室数据前，如果看板已满，最早结束（`done`、`failed`、`cancelled`）的卡片移入归档，始终留出一个空位，新任务可以继续创建。
- 未完成的任务（排队、执行中、暂停、待验收、受阻）永远不会归档；200 张都未完成时，新建任务会被拒绝。晨报流程中尚未投递的当前任务也留在看板上。
- 归档存放在办公室数据目录的 `office.sqlite`（表 `task_archive` 和全文索引 `task_archive_fts`）。选择它是因为它已经保存历史对话、成果和执行步骤的归档，会随数据目录一起备份，并且已经由对账脚本读取。
- 每条归档保存：统一任务记录、原始卡片（原样）、成果（visual）编号与摘要、执行步骤、群聊交接、父任务与子任务编号。归档写入在 state.json 保存之前完成，中途中断最多出现“两边都有”，不会“两边都没有”。
- 「链路与额度」照常列出归档任务并可回放；「查看成果」仍按成果编号打开。成果本身仍受原有 40 条成果上限约束。

## 检索

本机只读接口（仅接受同源 GET）：

- `GET /api/local/tasks?q=&status=&source=&member=&from=&to=&limit=&offset=`：同时检索看板和归档。`q` 匹配标题、目标和成果摘要；`from`/`to` 为 `YYYY-MM-DD` 或毫秒时间戳，按最近更新时间筛选。
- `GET /api/local/tasks/<任务编号>`：按任务编号查询，看板优先，其次归档。

任务面板底部的「任务历史与检索」提供搜索框和状态、来源、成员、日期筛选，可直接「查看成果」或「回放」。

## 数据迁移（schemaVersion 2 → 3）

首次用新版本打开 schemaVersion 2（或更早）的数据时，`scripts/office-backup.mjs` 先完整备份数据目录（`<时间>-pre-schema-3`，2.16 数据仍为 `-pre-3.0`），校验后把所有已结束的卡片移入归档，再写入 `schemaVersion: 3`。随后运行 `scripts/reconcile-office-data.mjs <备份> <当前>`：归档中的任务计为“仍在”，报告里单独列出归档数量，不算丢失也不算字段变更。
