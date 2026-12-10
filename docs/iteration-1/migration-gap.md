# 第 1 轮：Harness 2.16 → 3.0 迁移差距与验收清单

本文对照 Harness 2.16 与本仓库 3.0 源码，逐项说明五类能力的现状、证据和建议迁移方式，再给出升级与回滚的验收清单。本轮只做分析，不改生产代码。

## 对照范围

| 一侧 | 读取的内容 |
| --- | --- |
| Harness 2.16 | `office-harness/` 下的 `README.md`、`harness.py`、`planner.py`、`mac_bridge.py`、`mac_service.py`、`providers.py`、`monitor_server.py`、`package_harness.py`、`install_ui.py`；`~/Applications/Harness.app/Contents/Resources/runtime/` 下的 `package.json`（2.16.0）和 `worker/index.js` 第 688、767 行 |
| 3.0 源码 | 本工作树（`package.json` 3.0.0），重点是 `worker/`、`scripts/project-*.mjs`、`scripts/coordinator-*.mjs`、`scripts/local.mjs`、`scripts/office-location.mjs`、`public/` |

先说明一个关键前提：Harness 2.16 不是一份独立代码库，而是“原版 Agent Office 2.16 + 三层外挂”：

1. **Python 编排层**（`office-harness/*.py`）：私聊派单、写审循环、流水线、并行、排期，以 MCP 客户端身份接入办公室。
2. **界面补丁层**（`install_ui.py` + `patch_scene.py`）：用字符串替换给 2.16 的 `workspace.js`、`scene.js`、`embed.js`、`index.html`、`local.mjs` 打补丁，并加入 `harness-*.js`、`flow-arcs.js`、`monitor.*`。
3. **编程模块**：`install_ui.py` 的 `PROJECT_SOURCE` 指向同级的 `Agent-Office-github`，从中复制 `project-codex.mjs`、`project-harness.mjs`、`project-mcp.mjs`、`project-auth.mjs` 等文件。也就是说，团队编程本来就源自这个仓库。

另外，Harness.app 内的 `worker/index.js` 与本仓库 `worker/index.js` 逐行比较，**只有第 9 行 `VERSION` 不同**（`2.16.0` → `3.0.0`）。办公室状态的数据结构、MCP 工具和容量规则完全一致，这是数据可以原地共用的主要依据。

## 结论速览

| 能力 | 状态 | 一句话 |
| --- | --- | --- |
| 团队编程（规划 / 编程 / 审核 / 返工，两次修复） | **已在 3.0** | 逻辑与 2.16 补丁同源，3.0 还多了登录恢复和测试沙箱 |
| 私聊派单（每单 ≤5 项、并行 / 流水线、plan.json 校验） | **部分具备** | 3.0 有更通用的 Coordinator 任务图，但没有“私聊 Claude 一句话派单”这条入口，也没有 5 项上限与 Gemini / Kimi CLI 执行者 |
| 链路与额度面板（3086 端口） | **缺失** | 3.0 有 3D 交接弧线和编程步骤，没有额度查询、今日 Token、全局链路列表和 3086 服务 |
| 自动接单服务 | **缺失（外部可兼容）** | 3.0 源码没有 launchd 服务；但 2.16 的 Python 服务所依赖的接口在 3.0 中保持不变 |
| 16 名成员 / 200 张卡片上限 | **已在 3.0（原样保留）** | 同一行代码、同一数值；第 2 轮扩到 32 人时需要改这里 |

## 逐项分析

### 1. 团队编程：已在 3.0

**2.16 的行为**（`README.md`「团队编程」）：Claude 规划，Codex 通过项目工具写文件，Claude 根据计划、差异和测试输出审核；测试失败或审核退回触发返工，共两次修复机会；到上限显示失败并保留改动；同目录不能并发写入；可从「历史任务」继续；会话存于数据目录 `projects/`。

**3.0 的对应实现：**

- `scripts/project-sessions.mjs:296-420` `runTurn()`：`engine === 'harness'` 时先 `harnessLead({phase: 'plan'})` 规划，再 `for (round = 1; round <= 3; round++)` 循环编程 → 可选 `npm test` → `harnessLead({phase: 'review'})` 审核。第 3 轮仍未通过时抛出“两次修复后 npm test 仍未通过”或“两次修复后 Claude 审核仍未通过”。三轮即“首轮 + 两次返工”，与 2.16 一致。
- `scripts/project-harness.mjs`：调用本机 Claude CLI，`reviewVerdict()` 校验 `{pass, issues}`，与 `harness.py` 的 `verdict()` 规则相同（结论与问题列表必须一致）。
- `scripts/project-codex.mjs`、`scripts/project-mcp.mjs`：Codex CLI 通过项目工具读写文件。
- `scripts/project-auth.mjs`、`scripts/project-login.mjs`：登录过期时等待并重试，对应 2.16 的 `login_gate.py`。
- `scripts/project-test-sandbox.mjs` + `.sb`：自动测试在沙箱中运行，比 2.16 README 描述的“当前用户权限运行”更严格。
- `scripts/agent-studio.mjs:227-239`：检测到 Claude CLI 时注册虚拟成员 `harness`（「Harness 团队」）。
- `public/taskbench.js:58,270,337`：引擎选项「团队编程 / 成员默认 / Codex CLI」；`public/coding-activity.js`：Claude 与 Codex 工位及交接、审核、返工连线；`public/workspace.js:1597`：从链路回到编程会话。
- 测试：`tests/project-harness.test.mjs`、`tests/coding-activity.test.mjs`。

**差异（需要在验收中确认，不阻塞）：**

- 2.16 在团队视图（`?view=team&agent=harness&coding=1`）里打开编程面板，这个入口由 `install_ui.py` 的 `patch_workspace` 注入；3.0 在常规工作台选择 `harness` 成员后进入，没有 `view=team` 参数。旧书签会落到普通工作台。
- 2.16 的「回放链路」入口在 3086 面板里（见第 3 项），3.0 目前没有回放。

**迁移方式：** 不需要搬代码。只需在验收时用同一份数据确认 `projects/` 下的旧会话能在 3.0 列出并继续（见清单 C、D）。如需保留旧书签，可在 `public/workspace.js` 把 `view=team&coding=1` 映射到 `harness` 会话，工作量很小。

### 2. 私聊派单：部分具备

**2.16 的行为**（`mac_bridge.py`、`harness.py`、`planner.py`）：

- 用户私聊 `harness` 成员，`MacBridge.inbox()` 读取未回复消息，按消息 ID 生成幂等 `request_id` 建任务（`hf_msg_*`）。「帮助」「演示」不调用模型。
- Claude 输出 `plan.json`，`planner.parse()` 严格校验：字段只能是 `goal / mode / writer / acceptance / depends_on`；项目数 1–`LIMIT`（5）；`mode ∈ {review, pipeline, parallel}`；`pipeline / parallel` 的 writer 只能填 `gemini`；`depends_on` 只能指向更早的项目且不重复；`goal`、`acceptance` 1–4000 字。
- `review`：writer 起草、Claude 审核，最多 3 轮；`pipeline`：Kimi 整理 → Gemini 起草 → Claude 校对；`parallel`：Gemini 与 Kimi 用两个线程同时作答，Claude 汇总。
- 多个排队任务时，Claude 额外调用一次排序（`planner.ORDER_SCHEMA`），高优先级优先，已启动任务不抢占。
- 每步在临时目录里只拿到规则文件、交接单和指定输入；所有产物写入 `outputs/<id>/` 并逐步做本地 Git 提交，日志在 `log.jsonl`。
- 执行者是 CLI：Gemini 用 `agy`，Kimi 用 `kimi`，Codex 只读沙箱，Claude 只读工具并有 0.50 美元单次上限（`providers.py`）。
- 进度用子任务、`report_step`、`publish_visual` 写回办公室，结束时回复原私聊。

**3.0 已有的对应能力：**

- `scripts/coordinator-engine.mjs`：模型生成 JSON 任务图，程序校验字段（`PLAN_FIELDS`）、循环与缺失依赖、成员资格、独立审核者（必须不同模型）、预算；每次规划最多 3 次机会（`MAX_PLAN_CALLS`），失败后自动重规划 1 次（`MAX_REPLANS`）；`max_attempts` 1–10。
- 依赖满足的独立分支可同时执行，等价于 2.16 的 `parallel`；`depends_on` 链等价于 `pipeline`；执行 + 独立验收 + 返工等价于 `review`。
- `scripts/coordinator-service.mjs`、`docs/WORKSPACE.md`「Coordinator 目标」：HTTP 接口、计划批准、最终验收、Markdown 交付下载。

**差距：**

| 2.16 要求 | 3.0 现状 |
| --- | --- |
| 私聊一句话即派单，无需批准 | Coordinator 需要在「目标与流程」页填写目标、预算，并**手动批准计划** |
| 每单最多 5 项，超出按相关性合并 | 任务图允许 1–32 项（`coordinator-engine.mjs:150`） |
| 三种固定流程 `review / pipeline / parallel` | 通用 DAG，`mode` 表示执行方式（`text / project / mcp`），不是流程类型 |
| plan.json 字段与上述规则一致 | 字段不同，校验更通用；没有“pipeline / parallel 只能 writer=gemini”这类规则 |
| Gemini（agy）、Kimi CLI 作为执行者 | Coordinator 调用的是已配置的 API 成员或外部 MCP 成员（`coordinator-runtime.mjs`），没有 agy / kimi CLI 适配 |
| 排队任务由 Claude 排序 | 无对应 |
| 每步产物写入本地 Git 仓库 | 记录在数据目录 `coordinator/`，无 Git 历史 |
| 结束后回复原私聊并发布成果 | 交付在目标详情和下载里，不回写私聊 |

**迁移方式（建议两步）：**

1. **短期，保留外挂**：继续用 2.16 的 Python 服务（`mac_bridge.py`）连 3.0。它只用 MCP 工具（`register_agent`、`get_messages`、`create_task`、`claim_task`、`report_step`、`publish_visual`、`reply_message` 等），3.0 的 `worker/index.js` 与 2.16 相同，接口兼容。这一步不改 3.0 代码，只做验收。
2. **中期，并入 Coordinator**：新增“私聊入口”适配层，把 `harness` 私聊转成一个 Coordinator 目标并自动批准；增加 `limits.maxTasks = 5` 的配置项（私聊入口用 5，目标页保持 32）；把 `review / pipeline / parallel` 做成三套工作流模板（与现有 `public/workflow-templates.js` 同一机制）；为 agy、kimi 写 `coordinator-executors.mjs` 执行器，沿用 `providers.py` 的只读与登录检测规则；`planner.parse()` 的规则作为私聊入口的附加校验并移植其单元测试（`office-harness/tests/test_planner.py`）。估计 3–5 个工作日，其中执行器和权限隔离最费时。

### 3. 链路与额度面板（3086）：缺失

**2.16 的行为**（`README.md`「全局链路与额度」、`monitor_server.py`、`quota_core.py`、`quota_extra.py`、`metering.py`、`flow_history.py`、`monitor/`）：

- 独立只读服务，只监听 `127.0.0.1:3086`，由用户服务 `local.agent-office.harness.monitor` 拉起（`monitor_service.py`）。
- 全局链路：每秒合并办公室看板与 `log.jsonl`，按主任务归并子任务，可按任务、模型、状态筛选，并排节点表示并行，可「回放链路」「查看成果」「查看代码」。
- 额度：Claude、Codex、Kimi 通过本机 CodexBar，Gemini 通过 `agy usage --json`；显示已用比例、剩余、重置时间和倒计时，约 60 秒查询一次，同源至少间隔 15 秒。
- 今日 Token 与估算金额、各成员累计调用和失败次数；登录状态。
- 办公室通过补丁加入的 `/api/local/harness-snapshot` 同源代理读取（`install_ui.py:patch_local`），并严格裁剪字段。

**3.0 现状：**

- 有：`public/scene-links.js` 3D 交接、审核、返工弧线；`public/coding-activity.js` 编程步骤；`project-sessions.mjs` 每轮 `flow` 记录；Coordinator 的尝试与用量（token 预算结算）；`scripts/agent-studio.mjs:178` 记录工作室成员调用次数（`usage.json`）。
- 没有：3086 服务、`/api/local/harness-snapshot`、额度查询（全仓库无 `CodexBar` / `agy usage`）、今日 Token、全局链路列表与筛选、链路回放。

**迁移方式：** 不建议继续用 3086 外挂端口加同源代理的方式。建议在 3.0 本机服务里新增只读接口 `GET /api/local/trace`（链路，合并看板、`projects/` 的 `flow`、`coordinator/` 尝试记录和兼容期的 `log.jsonl`）和 `GET /api/local/quota`（额度与今日 Token），把 `quota_core.py`、`quota_extra.py`、`metering.py` 的读取逻辑改写成 Node 模块，前端面板放进工作台顶部「链路与额度」。兼容期内 3086 可继续独立运行，验收时两边数据对得上即可。估计 4–6 个工作日；额度来源依赖本机 CodexBar 和 agy，需要先确认它们在目标机器上的版本。

### 4. 自动接单服务：缺失（外部可兼容）

**2.16 的行为**（`mac_service.py`、`README.md`「自动接单服务」）：

- launchd 用户服务 `local.agent-office.harness`，`KeepAlive.PathState` 绑定办公室运行锁目录，办公室启动时拉起、关闭后退出；日志在 `~/Library/Logs/AgentOfficeHarness.log`。
- `mac_bridge.selected()` 校验 `~/.agent-office/office-location.json` 的 `dataDir` 是否为 `~/Library/Application Support/Agent Office/Office`，再读 `.pi-runner-<sha256 前 24 位>/instance.json`，用 `GET /api/local/instance` 核对进程 ID。
- 双击「启用 / 停用自动接单.command」开关。

**3.0 现状：**

- 源码中没有 launchd 安装器，也没有任何 `LaunchAgents` 引用。
- 但服务依赖的三个接点都在：`scripts/office-location.mjs:132` `officeRunnerDir()` 命名规则相同；`scripts/local.mjs:588` 仍写 `instance.json`；`scripts/local.mjs:251` 仍提供 `/api/local/instance`。macOS 启动器 `macos/start-office.cjs:83` 仍把 `~/Library/Application Support/Agent Office/Office` 作为旧默认目录候选。
- 3.0 自带的成员运行器（工作室成员、Pi）在收到私聊或任务时会被 SSE 事件总线即时唤醒（`docs/WORKSPACE.md`「实时流式输出」），这是 3.0 内置的“自动接单”，但只覆盖 API / Pi 成员，不覆盖 Harness 团队的私聊派单。

**迁移方式：** 短期继续用 2.16 的 launchd 服务连接 3.0，验收它在 3.0 下能识别实例（清单 E）。中期随第 2 项一起并入：私聊入口改由 3.0 本机服务内的调度器处理，launchd 服务退役，保留「启用 / 停用」开关为工作台设置项。退役前要确认 `--data-dir` 指向其他目录时，旧服务会因 `selected()` 校验失败而暂停接单，不会误接其他办公室（这是期望行为）。

### 5. 16 名成员 / 200 张卡片上限：已在 3.0（原样保留）

| 规则 | 2.16（Harness.app） | 3.0（本仓库） |
| --- | --- | --- |
| 注册成员上限 16 | `worker/index.js:688` | `worker/index.js:688`，同一行 |
| 任务上限 200 | `worker/index.js:767` | `worker/index.js:767`，同一行 |
| 整体替换校验 | `worker/index.js:863-864` | `worker/index.js:863-864` |
| 提及上限 16 | `worker/index.js:531` | `worker/index.js:531` |
| 晨报超额归档 | — | `worker/briefings.js:134` |
| 3D 场景临时工位上限 16 | 补丁内 | `public/coding-activity.js:44` `sceneRoster()` |

`mac_bridge.py:167-171` 在任务满额时回复“办公室任务已满”，3.0 抛出的错误文本（`Task capacity is 200.`）与 2.16 相同，所以这条提示在 3.0 下仍然生效。

**迁移方式：** 本轮无需改动。第 2 轮扩到 32 人时需要同步修改上表所有位置以及 `public/layout.js` 的工位布局，并为 `validateReplacement` 增加对旧 16 人数据的向前兼容测试。

## 升级 / 回滚验收清单

原则：**只用一份旧数据的副本做验收**，不碰正在使用的原办公室；每一项都要记下“旧值 / 新值 / 是否一致”。“两个入口”指 Harness.app（2.16 入口）和 3.0 入口（`agent-office` 命令或 3.0 的 Mac App）；两者都必须能派单并看到结果。

### A. 准备

- [ ] 退出 Harness.app 和原版 Agent Office；`launchctl print gui/$(id -u)/local.agent-office.harness` 确认自动接单服务已停止，或双击「停用自动接单.command」。
- [ ] 复制 `~/Library/Application Support/Agent Office/Office` 为只读基线 `Office-baseline`，再复制一份工作副本 `Office-r1`。同时复制 `office-harness/outputs/` 和 `log.jsonl`（只复制，不在原目录操作）。
- [ ] 对基线导出清单：`state.json` 中 `agents`、`tasks`、`activities`、`visuals`、`messages` 的数量与 ID 列表；`projects/` 下的会话目录列表；`studio/` 下的成员配置文件列表；`outputs/` 下的任务目录列表。记录 `state.json` 的 `version`（应为 1）和 `revision`。
- [ ] 记录基线的 `sha256`（`state.json` 与 `projects/` 内每个会话 JSON），用于回滚后比对。

### B. 升级启动

- [ ] 用 3.0 入口指向工作副本启动：`agent-office --use-existing <Office-r1 路径>`（或设置 `OFFICE_DATA_DIR`）。启动日志打印的“办公室数据”应为工作副本路径。
- [ ] 打开工作台，没有“state.json 的格式不属于支持的 Agent Office 数据”报错。
- [ ] `state.json` 的 `version` 仍为 1；3.0 首次写入后 `revision` 只增不减。

### C. 逐项对账

**成员**
- [ ] 成员数量与 ID 列表与基线一致（含 `harness`、`harness-gemini`、`harness-kimi`、`harness-codex`）。
- [ ] 每位成员的名称、角色、模型、停用状态（`managedDisabled`）与外观一致。
- [ ] 工作室成员配置（`studio/`）全部可见，API 密钥未在界面明文显示。
- [ ] 3.0 的虚拟成员「Harness 团队」与旧 `harness` 成员没有重复工位。

**任务**
- [ ] 任务数量与 ID 列表一致，且不超过 200。
- [ ] 抽查每种状态（`queued / active / done / failed / blocked`）至少一张卡片：标题、执行者、优先级、进度、结果文本、子任务关系一致。
- [ ] 2.16 私聊派单产生的 `hf_msg_*`、`hf_sub_*` 请求 ID 原样保留，主任务与子任务的对应关系可追溯。
- [ ] 升级时处于 `active` 的任务没有被 3.0 自动重新调用模型。

**会话**
- [ ] 私聊与频道消息条数一致；`harness` 私聊中的派单原文和回复都在。
- [ ] `projects/` 下的编程会话数量一致；每个会话的轮次、计划、审核意见、测试输出、差异都能在 3.0 打开。
- [ ] 中断的编程会话可在 3.0「历史任务」中继续，且不会重放已完成的规划、测试或审核。

**成果**
- [ ] 「成果」列表数量与基线 `visuals` 一致，抽查文档、表格、HTML 三类各一份能打开且内容一致。
- [ ] `outputs/<id>/final.md` 与对应成果的预览一致；超长成果提示“完整内容见 …”的路径仍有效。
- [ ] 下载的成果文件名和内容与基线一致。

### D. 两个入口的功能验收

**3.0 入口**
- [ ] 普通派单：在看板给任一成员派一张卡，完成后在「成果」看到结果。
- [ ] 团队编程：选择 `harness` →「团队编程」，在临时测试项目里跑一轮，能看到规划、编程、审核步骤；人为制造一次测试失败，确认触发返工，两次修复后仍失败时显示失败并保留改动。
- [ ] Coordinator 目标：创建一个两项任务的目标，批准、执行、验收、下载交付。
- [ ] 私聊 `harness` 发「演示」：在兼容期内由 2.16 Python 服务处理，回复中出现“离线演示”，不消耗额度。

**Harness.app 入口（2.16）**
- [ ] 在 3.0 运行期间不要同时打开 Harness.app 指向同一数据目录（运行锁会阻止，确认提示清楚）。
- [ ] 关闭 3.0 后，用 Harness.app 打开同一工作副本：私聊「演示」能派单并回复；看板、成果中能看到 3.0 期间新增的任务和成果。
- [ ] 3.0 期间新增的数据字段不会让 2.16 报错或丢弃记录（重点看 `projects/` 会话和 `coordinator/` 目录，2.16 应忽略后者）。

### E. 自动接单与链路面板（兼容期）

- [ ] 用工作副本启用 `local.agent-office.harness`，3.0 启动后服务日志出现“已连接 Mac Agent Office”；关闭 3.0 后服务退出。
- [ ] 私聊 `harness` 发一条真实任务（建议 1 项 review），能建主任务、子任务，结束时回复原私聊并发布成果。
- [ ] 打开 `http://127.0.0.1:3086/`，新任务出现在链路列表中；记录额度卡片能否读到数据（3.0 内没有 `/api/local/harness-snapshot` 代理，工作台顶部的「链路与额度」入口不存在属于已知差距）。

### F. 回滚

- [ ] 退出 3.0，停止自动接单服务。
- [ ] 方案一（推荐）：直接让 Harness.app 指向基线 `Office-baseline` 的新副本，确认 A 中记录的数量和 `sha256` 全部一致。
- [ ] 方案二：让 Harness.app 继续使用 3.0 写过的工作副本，重复 C 的成员、任务、会话、成果对账，确认 3.0 期间新增的记录在 2.16 下可见、可打开。
- [ ] `~/.agent-office/office-location.json` 的 `dataDir` 恢复为原值；`office-harness/install_ui.py restore` 和 `package_harness.py` 的备份目录（`~/Library/Application Support/Agent Office/Harness Backups/`）未被本次验收改动。
- [ ] 回滚后用 Harness.app 再做一次「演示」派单和一次普通派单，都能看到结果。

## 待确认问题

1. “两个入口都能派单和看结果”目前理解为 Harness.app（2.16）与 3.0 入口。若指的是 3.0 内的“团队对话”和“团队编程”两个面板，清单 D 需要调整。
2. 私聊派单的长期方案是否接受“并入 Coordinator 并自动批准”？这会改变 2.16“一句话即派单、无需批准”的体验，需要产品确认默认是否免批准。
3. 链路与额度是否要保留独立的 3086 页面（便于单独打开），还是只放在工作台内？
4. Gemini（agy）和 Kimi CLI 是否仍是第 1 轮必须的执行者？如果改为 API 成员，私聊派单的迁移工作量可减少约一半。
5. 第 2 轮 32 人目标会改动 `worker/index.js` 的容量常量；届时 2.16 无法再打开超过 16 人的数据，回滚方案二将失效，需要在第 2 轮前定好回滚窗口。
