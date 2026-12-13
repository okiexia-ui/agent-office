# 第 1 轮：Harness 2.16 → 3.0 迁移方案与验收清单

目标：所有功能最终只在一个应用里，即用 3.0 源码打包的 Mac App。迁移完成后，Harness.app（2.16）和 `office-harness/` 下的独立 Python 服务一并退役。本文先记录已定的决策，再给出现状对照、按顺序执行的迁移计划和升级 / 回滚验收清单。本轮只做分析，不改生产代码。

## 决策记录

| # | 议题 | 决定 |
| --- | --- | --- |
| 1 | 验收里的“两个入口” | 指 3.0 App 内的**团队对话面板**和**团队编程面板**，两者都要能派单、看结果。Harness.app 不再是入口 |
| 2 | 私聊派单 | 私聊订单改由 Coordinator 执行。计划**不超过 5 项且不含对外操作**（推送、发送、删除、部署、付款）时自动批准，否则等人工批准。私聊保留 5 项上限；显式创建的目标仍为 1–32 项 |
| 3 | 链路与额度面板 | 改为 3.0 App 内的视图，同源提供数据。独立的 3086 页面和 launchd 监控服务退役 |
| 4 | 执行者 | 必需：Claude、Codex、Antigravity（`agy`）。Kimi 暂时移除，原 Gemini 的工作交给 Antigravity |
| 5 | 数据兼容与回滚 | 接受第 2 轮 32 人编制后 2.16 无法读取新数据。回滚 = 恢复升级前的备份，不是让 2.16 读新数据。要求：首次启动 3.0 前自动备份、数据结构版本标记、用 `scripts/reconcile-office-data.mjs` 核对（Antigravity 在 `r1-reconcile` 分支开发） |
| 6 | 自动接单 | 并入 3.0 App 自身进程，随 App 启动和退出，不再有独立服务 |

## 现状对照

Harness 2.16 = 原版 Agent Office 2.16 + 三层外挂：Python 编排层（`harness.py`、`planner.py`、`mac_bridge.py`、`providers.py`）、界面补丁层（`install_ui.py` 字符串替换 2.16 前端，加入 `harness-*.js`、`monitor.*`）、编程模块（从本仓库复制 `project-*.mjs`）。Harness.app 的 `worker/index.js` 与本仓库逐行比较只有第 9 行 `VERSION` 不同，现有 `state.json`（`version: 1`）可以直接被 3.0 读取。

| 能力 | 3.0 现状 | 依据 |
| --- | --- | --- |
| 团队编程（规划 / 编程 / 审核 / 返工，两次修复） | 已具备 | `scripts/project-sessions.mjs:296-420` 三轮循环；`scripts/project-harness.mjs` Claude 规划与审核；`project-codex.mjs`、`project-auth.mjs`、`project-test-sandbox.mjs`；前端 `public/taskbench.js`、`public/coding-activity.js` |
| 私聊派单（≤5 项、并行 / 流水线、plan.json 校验） | 部分具备 | `scripts/coordinator-engine.mjs` 有任务图、依赖、独立验收、重规划，但需手动批准、上限 32、无私聊入口、无三种固定流程、无 agy 执行器 |
| 链路与额度（3086） | 缺失 | 只有 3D 交接弧线（`public/scene-links.js`）和编程步骤；全仓库无额度查询、今日 Token、链路列表 |
| 自动接单服务 | 缺失 | 无 launchd 或进程内私聊接单；3.0 的 SSE 唤醒只覆盖 API / Pi 成员 |
| 16 名成员 / 200 张卡片上限 | 已具备，原样保留 | `worker/index.js:688`、`:767`、`:863-864`，与 2.16 同一行同一数值 |

## 迁移计划（按顺序）

每一步合入前都要通过 `npm test`、`npm run check` 和该步的验收条件。

### 第 1 步：数据保护（先于一切功能）

- **做什么**：首次启动 3.0 前自动备份办公室数据；写入数据结构版本标记；接入核对脚本。
- **放在哪**：启动器 `macos/start-office.cjs`（`selectOffice` 之后、启动服务之前）和 CLI 启动路径 `scripts/local.mjs`。备份放在 `~/Library/Application Support/Agent Office/Backups/<时间>-pre-3.0/`，内容为整个数据目录（`state.json`、`projects/`、`studio/`、`coordinator/`）。版本标记写在 `state.json` 的新字段 `schemaVersion`（由 `worker/index.js` 读写，不改现有 `version: 1` 校验）；缺少该字段视为 2.16 数据，触发备份后再写入。核对脚本 `scripts/reconcile-office-data.mjs` 从 `r1-reconcile` 分支合入。
- **验收**：用 2.16 数据副本首次启动，备份目录生成且与原数据逐文件 `sha256` 一致；再次启动不重复备份；`schemaVersion` 已写入；`reconcile-office-data.mjs <备份> <当前>` 输出成员、任务、会话、成果全部一致。

### 第 2 步：执行器（Claude、Codex、Antigravity）

- **做什么**：Coordinator 能把节点交给本机 CLI 执行。Claude、Codex 复用现有调用；新增 Antigravity 执行器，移植 `providers.py` 中 `agy` 的只读配置（`office-reader` 代理文件、禁止命令 / 写文件 / 网络 / MCP 的 `permissions.deny`）、登录失败识别和用量解析。Kimi 不移植。
- **放在哪**：`scripts/coordinator-executors.mjs` 新增 `createCliTaskExecutor`，Claude 复用 `project-harness.mjs` 的调用与预算上限，Codex 复用 `project-codex.mjs`，`agy` 新建 `scripts/project-agy.mjs`；登录等待复用 `project-auth.mjs`。
- **验收**：单元测试覆盖三个 CLI 的成功、登录过期、超时、空回复；`agy` 子进程无法执行命令或写文件（用测试替身断言传入的参数）；假 CLI 下一个三节点目标能跑完。

### 第 3 步：私聊入口并入 Coordinator（含自动接单）

- **做什么**：在 App 进程内监听发给 `harness` 的私聊，转成 Coordinator 目标。私聊目标上限 5 项；符合决策 2 时自动批准，否则在原私聊回复“等待批准”并附链接。保留「帮助」「演示」不调用模型；按消息 ID 生成幂等 `request_id`；结束后回复原私聊并发布成果。原 `review / pipeline / parallel` 做成三套工作流模板，Gemini 角色换成 Antigravity，Kimi 的“整理材料”交给 Antigravity 或 Claude。
- **放在哪**：新建 `scripts/coordinator-intake.mjs`，由 `scripts/local.mjs` 在服务启动时创建、退出时停止，通过 `scripts/local-events.mjs` 唤醒（取代 `mac_bridge.py` 轮询和 `mac_service.py`）。`coordinator-engine.mjs` 增加按来源区分的上限（私聊 5、目标 32）和 `autoApprove` 判定；模板加到 `public/workflow-templates.js`。
- **对外操作判定**：规划 JSON 每个节点增加必填布尔字段 `outward`，程序另对标题和验收标准做关键词检查（推送、发送、删除、部署、付款及英文 push / send / delete / deploy / pay），任一命中或存在 `mode: 'mcp'` 节点即转人工批准。
- **防止重复接单**：启动时若发现 `local.agent-office.harness` 仍在运行（`launchctl print` 成功）或 `office-harness/.runtime/mac.lock` 被占用，暂停私聊接单并在工作台提示先停用旧服务。
- **验收**：移植 `office-harness/tests/test_planner.py` 的校验用例（字段、数量、依赖只指向前序且不重复）；6 项计划被拒或合并；含“部署”的 3 项计划等待人工批准，不含对外操作的 3 项计划自动批准；同一私聊重复投递只建一个目标；App 退出后不再有接单进程。

### 第 4 步：链路与额度视图

- **做什么**：把 3086 面板改为 App 内视图。链路数据合并看板任务、`projects/` 的 `flow` 和 `coordinator/` 尝试记录（迁移期兼容读取 `office-harness/log.jsonl`）；额度覆盖 Claude、Codex（CodexBar）和 Antigravity（`agy usage --json`），保留 60 秒查询、同源 15 秒间隔、失败保留上次结果并标注时间；今日 Token；链路回放和「查看代码」「查看成果」。
- **放在哪**：`scripts/local.mjs` 新增只读接口 `GET /api/local/trace`、`GET /api/local/quota`（沿用现有 Host / Origin 校验）；新建 `scripts/office-quota.mjs`（移植 `quota_core.py`、`quota_extra.py`、`metering.py` 的读取逻辑，去掉 Kimi）；前端新建 `public/trace-view.js`，从工作台顶部「链路与额度」进入。
- **验收**：接口只接受 GET、不允许跨域读取；额度来源缺失时显示原因而非报错；一个私聊目标和一个编程会话都出现在链路列表并可回放；页面隐藏时停止查询。

### 第 5 步：团队编程补齐

- **做什么**：功能已在 3.0，只补入口兼容：旧链接 `?view=team&agent=harness&coding=1` 打开团队编程面板；链路回放跳回对应轮次。
- **放在哪**：`public/workspace.js` 的初始路由。
- **验收**：旧链接直接进入团队编程面板；`projects/` 下 2.16 时期的会话可列出、打开、继续。

### 第 6 步：退役旧组件

- **做什么**：升级说明中加入停用步骤：`launchctl` 停用 `local.agent-office.harness` 和 `local.agent-office.harness.monitor`，移除 `~/Library/LaunchAgents` 下两个 plist，归档 Harness.app 与 `office-harness/` 的 `.command` 入口。App 只检测并提示，不自动删除用户文件。
- **放在哪**：`docs/APP.md` 升级章节；第 3 步的检测提示。
- **验收**：停用后 3.0 App 是唯一接单进程；3086 端口无监听；工作台不再出现旧服务提示。

第 2 轮（32 人编制）需要同步修改 `worker/index.js:531/688/863`、`public/coding-activity.js:44` 和 `public/layout.js` 工位布局，并提升 `schemaVersion`。

## 升级 / 回滚验收清单

原则：只用一份旧数据的副本验收，不碰正在使用的原办公室；每项记录“备份值 / 当前值 / 是否一致”，以 `scripts/reconcile-office-data.mjs` 的输出为准，人工抽查为辅。

### A. 准备

- [ ] 退出 Harness.app 和旧版 Agent Office，停用 `local.agent-office.harness` 与 `local.agent-office.harness.monitor`。
- [ ] 把 `~/Library/Application Support/Agent Office/Office` 复制为工作副本 `Office-r1`，原目录不再参与验收。

### B. 首次启动与备份

- [ ] 用 3.0 App（或 `agent-office --use-existing <Office-r1 路径>`）首次启动，日志显示的数据目录为工作副本。
- [ ] 自动备份已生成，与启动前的工作副本逐文件一致；`state.json` 已有 `schemaVersion`，`version` 仍为 1。
- [ ] 第二次启动不再生成备份。

### C. 逐项对账（`reconcile-office-data.mjs <备份> <Office-r1>`）

- [ ] **成员**：数量、ID、名称、角色、模型、停用状态、外观一致（含 `harness`、`harness-gemini`、`harness-kimi`、`harness-codex` 旧工位）；`studio/` 配置齐全，密钥不明文显示；虚拟成员「Harness 团队」不重复占位。
- [ ] **任务**：数量和 ID 一致且不超过 200；各状态各抽查一张，标题、执行者、优先级、进度、结果一致；`hf_msg_*`、`hf_sub_*` 请求 ID 与主子任务关系保留；升级时处于 `active` 的任务没有被自动重新调用模型。
- [ ] **会话**：私聊与频道消息条数一致；`projects/` 编程会话数量一致，轮次、计划、审核意见、测试输出、差异可打开；中断会话可继续且不重放已完成步骤。
- [ ] **成果**：数量一致，文档、表格、HTML 各抽查一份内容一致，下载文件名与内容一致。

### D. 两个面板的功能验收（同一个 App）

- [ ] **团队对话面板**：私聊 `harness` 发「演示」，离线回复且不消耗额度；发一条 3 项以内、无对外操作的任务，自动批准、执行，结束后原私聊收到回复，「成果」出现结果；发一条含“部署”的任务，停在等待批准，批准后继续。
- [ ] **团队编程面板**：在临时测试项目跑一轮团队编程，依次出现规划、编程、审核；制造一次测试失败触发返工；两次修复仍失败时显示失败并保留改动。
- [ ] **链路与额度视图**：上面两个任务都出现在链路列表，可回放；Claude、Codex、Antigravity 额度卡片显示读数或明确的不可用原因。
- [ ] **自动接单**：App 运行时私聊被接单；退出 App 后没有残留接单进程，期间收到的私聊在下次启动后处理一次且只处理一次。

### E. 回滚

- [ ] 退出 3.0 App。
- [ ] 把自动备份目录复制回原数据位置（或用 Harness.app 指向备份的新副本），`reconcile-office-data.mjs <备份> <恢复后>` 全部一致。
- [ ] `~/.agent-office/office-location.json` 的 `dataDir` 指回恢复后的目录。
- [ ] 若需临时回到 2.16 接单，重新启用两个 launchd 服务；用 Harness.app 做一次「演示」派单和一次普通派单，都能看到结果。
- [ ] 记录：回滚会丢失升级后新增的数据，恢复前需导出要保留的成果。
