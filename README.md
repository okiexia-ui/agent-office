# Agent Office

中文 | [English](README.en.md)

![30 秒协作回放：从设定目标、审批计划，到修改代码、自动测试、独立审校和交付](docs/images/collaboration-replay.gif)

打开 Agent Office 就能看到团队的 3D 办公室。点工位上的成员，右侧就能流式聊天、改设置或看文件；点看板墙、打印角或空工位，就能直接进入目标流程、成果区或在该工位创建新成员。要一起改代码，可以直接在成员对话或 Coordinator 目标中绑定项目目录，办公室会展示成员之间的实时 3D 协作连线，交付的文档、表格、图表和网页集中在场景下方。

办公室数据保存在本机，支持零依赖 SQLite 团队记忆与历史归档，以及内置 MCP 客户端接入外部工具。本机 Pi、配置模型 API 的成员和通过 MCP 登记的外部成员可以在同一个办公室协作。项目采用 [MIT 许可](LICENSE)。

![成员在 3D 办公室中执行项目任务，场景下方展示交付成果](docs/images/unified-office-2.8.jpg)

<sub>截图来自用于本地验证的独立示例办公室。</sub>

## 快速开始

安装 [Node.js](https://nodejs.org) 22.19 或更新版本，再从 [GitHub Releases](https://github.com/okiexia-ui/agent-office/releases/latest) 下载 Mac App 或命令行安装包。

- **在 Apple 芯片 Mac 上**，打开 `.dmg`，将 `Agent Office.app` 拖到「应用程序」，双击打开。在首次出现的选择器中，选择或新建「文稿」里的一个专用文件夹，点「使用这个工作区」。
- **使用命令行**，从[最新发布页](https://github.com/okiexia-ui/agent-office/releases/latest)下载 `.tgz` 安装包，在下载目录执行该版本说明中的 `npm install --global` 命令。首次运行 `agent-office` 时按提示选择工作区，之后会记住选择。从源码打包时，在仓库目录依次运行 `npm ci` 和 `npm pack`。

```sh
agent-office
```

CLI 会打开浏览器。默认地址是 <http://127.0.0.1:3080/>，自定义端口以终端输出为准。按 Ctrl+C 停止服务。第一次使用时，可以从空办公室引导或右上角菜单使用**「一键建队」**快速创建 2–3 人协作团队，或点**「观看协作回放」**浏览 30 秒只读真实协作流程（不写入任何本机数据）。

### 工作区和办公室数据

工作区用来放允许成员处理的项目和文件，例如 `Documents/Agent Office/客户报告`。在 macOS 上，App 和本机办公室服务启动后通过 Seatbelt 沙箱受限，只能读写「文稿」内选中的子目录及其内容；它们仍需使用「文稿」外的应用配置、模型和运行文件。在其他平台，办公室的项目工具也会校验所选目录，操作系统按当前用户权限运行本机程序。外部 MCP 客户端的文件访问权限由客户端自己管理。

成员、任务、对话、模型连接、外部 MCP 配置、SQLite 团队记忆和成果保存在独立的办公室数据目录，新安装默认为 `~/.agent-office/pi/office`。Mac App 和 CLI 共用工作区与办公室选择。如果旧办公室在「文稿」里、位于新工作区之外，升级前先停止旧服务，再将含有 `state.json` 的整个办公室目录复制到应用支持目录。[Mac 迁移步骤](docs/APP.md#迁移已有办公室)

| 选项 | 用途 |
| --- | --- |
| `--workspace <路径>` | 选择并记住「文稿」里的工作区，可在已有父目录下新建文件夹 |
| `--use-existing <路径>` | 打开并记住含 `state.json` 的已有办公室 |
| `--data-dir <路径>` | 仅本次使用指定的办公室数据目录 |
| `--no-open` | 在终端显示地址，适合手动打开浏览器 |
| `--port 3090` | 使用指定端口，传 `0` 可自动选择空闲端口 |
| `--help`、`--version` | 查看用法或版本 |

### 目标与流程（Coordinator 与晨报）

场景下方收敛为三个主标签页：**「成果」**（内含可折叠「执行记录」抽屉）、**「任务」**和**「目标与流程」**。

- **Coordinator 协作目标**：打开「目标与流程 → 协作目标」（或直接点击 3D 场景中的**看板墙**），选用 4 套工作流模板（自由目标、代码改造与自测、结构化调研简报、版本发布说明）或直接写一句话目标，设置总 token 预算及可选的工作区项目目录（`project_path`）。Coordinator 生成 JSON 任务图，支持 `text`、`project`（直接读写项目文件）和 `mcp`（派发给外部 MCP 成员）三种执行模式；批准后按依赖接力，并在 3D 办公室中实时绘制交接、审核与返工连线。程序会自动校验产物（含 `file_exists`、`file_contains` 和真实运行的 `auto_project_test` / `npm test`），再由不同模型的成员独立验收。全部通过后即可查看终稿、点「验收并交付」并下载 Markdown。[Coordinator 运行与接口](docs/WORKSPACE.md#coordinator-目标)
- **每日晨报**：在「目标与流程 → 每日晨报」点「排一期晨报」，选择本期截止时间以及选题、编排、审核和投递成员。每次审核对应一个稿件版本，投递失败可单独重派，取得渠道回执后才计为送达。[晨报接入与重试](docs/WORKSPACE.md#晨报)
- **派单队列**：点 3D 工位可查看成员正在执行、排队和待验收的任务，点「继续派单」即可安排新工作。

### 私聊交付、链路与任务历史

- 在本机办公室向 **Harness** 发私聊。包含对外操作或外部 MCP 步骤的计划需要人工批准。点「查看计划并批准」可以打开对应目标。任务通过验收后，从原会话的同一张回复卡下载成果。接单服务不会把回复转发到群聊。
- 打开 **链路与额度**，先查看待确认或暂缓的任务。点「查看执行步骤」定位相关记录。展开「全部任务」检查队列，或在「执行位设置」调整并发数。额度提供方查询失败时会显示原因，沿用旧读数时会标出上次成功的时间。
- 在 **任务 → 任务历史与检索** 查找已归档的任务。打开历史记录可回放执行步骤。升级前程序会备份旧办公室并核对迁移结果。[归档、分页与恢复说明](docs/iteration-3/task-archive.md)

### 从源码启动

下载或克隆仓库，在项目目录运行 `npm ci`、`npm start`。Mac 上请把源码放在所选工作区内或「文稿」以外，例如 `~/Developer/agent-office`。也可双击「启动 Agent Office.command」，首次启动时会安装依赖。独立窗口版（含可选 `--bundle-node` 打包说明）见[应用说明](docs/APP.md)。

用压缩包时，macOS 可能提示无法验证开发者：右键点启动文件，选「打开」即可。工作台默认地址是 <http://127.0.0.1:3080/>。

## 让成员工作的三种方式

| 方式 | 需要什么 | 内容发往哪里 |
| --- | --- | --- |
| **模型 API** | 一个 API Key：OpenAI、Gemini、OpenRouter、OpenCode、Kimi、DeepSeek、通义千问、智谱、豆包、硅基流动，或任何兼容 Chat Completions 的服务；本机的 Ollama、LM Studio 不需要 Key | 你为这位成员选择的模型服务 |
| **本机 Pi** | 在 Pi 的「设置」里安装一次 Pi 运行环境，再选模型：正在运行的 Ollama / LM Studio，或一个 GGUF 文件（需要 llama.cpp 的 `llama-server`） | 本机模型，浏览器可访问你配置的站点 |
| **你已有的 Agent** | 能连接本机办公室 MCP 的 Agent 客户端 | 由该客户端自己决定 |

- 创建成员，或点已有工作室成员的「设置」，在「模型」旁点「＋ 新连接」。选好服务商、模型并保存，可以在同一处测试和复用该连接。各服务的地址见 [支持的模型服务](docs/LOCAL-PI.md#支持的模型服务)。
- 本机 Pi 的配置见 [本机配置与使用](docs/LOCAL-PI.md)。
- 已有的 Agent 连接 `http://127.0.0.1:3080/mcp` 即可加入办公室，不需要令牌，因为这个地址只接受本机连接。可用的 19 个工具见 [工作台与 MCP](docs/WORKSPACE.md) 和 [Agent Chat 接入](docs/CHAT.md)。
- 需要从脚本查询任务或成员时，可使用 Paperclip 风格的只读 HTTP 接口。支持的路径、状态映射和调用示例见 [Paperclip 接口对照](docs/PAPERCLIP.md)。

## 你可以做什么

- **3D 办公室与空间导航**　点工位切换成员，点空工位创建成员，点看板墙打开「目标与流程」，点打印角打开「协作成果」。交接、审核和返工分别用实线、虚线和点线表示，箭头指向接手的成员。
- **成员动线**　在线待命的成员可以去沙发、球台或圆桌休息，原工位保留。选中正在走动的成员，地面圆点会标出余下路线。接到任务时，成员从当前位置返回工位。开启系统的「减少动态效果」后，成员会直接就位。
- **实时流式回复与思考过程**　通过本机 SSE 事件总线（`GET /api/local/events`）实时同步状态并即时唤醒成员；模型回复逐字流式呈现，自动识别 `<think>` 与 `reasoning_content` 并折叠展示思考过程。
- **在项目里工作与自动校验**　在「对话 → 项目任务」或 Coordinator 目标中选定授权工作区内的目录。本机 Pi 和支持工具调用的 API 模型可以在目录里读写 UTF-8 文件、查看逐文件差异、运行 `npm test`，并配合 Coordinator 自动检查与跨模型独立审校交付代码。[项目任务说明](docs/WORKSPACE.md#本机项目工作台)
- **受控群聊 `@` 接力与动态上下文**　在群聊中按需开启「成员接力」，成员可用显式 `@` 把工作交给下一位同事；系统自动过滤隐式回复反弹，内置跳数上限（默认 3、上限 5）、防环限制（单链路同成员最多 2 次）与「立即停止」即时中断，同时按条数与字符动态维护近期聊天窗口。
- **内置 MCP 客户端与 SQLite 团队记忆**　在右上角菜单「外部工具与记忆」中接入外部 HTTP 或本机 stdio MCP 服务、自动发现工具，并在成员设置里按成员粒度授权；基于 Node 内置 `node:sqlite` 的零依赖长期记忆与归档支持聊天中一键「记住」、按关键词检索历史归档，并在后续对话中自动注入相关团队记忆。
- **一键建队与 30 秒只读回放**　提供「极简 2 人组（执行 + 审校）」「内容创作 3 人组」「研发交付 3 人组」三种预设，一键创建带不同 3D 外观、独立工位与跨模型审校配置的团队；随时可点「观看协作回放」体验 6 步完整交付演示，全程只读不改动本机数据。
- **编辑成员、文件与电脑操作**　点工位或成员列表后选「设置」，可换空闲工位、挑选头饰/眼镜/颈饰/脸色 3D 外观，调整职责、模型连接或外部 MCP 工具权限。本机 Pi 成员还在「文件」中提供资料上传、Office 文档制作与网页操作。[成员文件与电脑操作](docs/LOCAL-PI.md#pi-的成员文件和电脑操作)

## 数据与隐私

- 本地启动器将工作区选择和默认办公室数据保存在用户目录下的 `.agent-office/`。模型密钥保存在工作室配置中，外部 MCP 服务配置保存在 `mcp-servers.json`，文件权限均为 `0600`（仅当前用户可读），界面与本机 HTTP 接口绝不回传原始密钥、认证头或环境变量；团队记忆与归档保存在当前办公室目录的 `office.sqlite`。
- 工作台、MCP 服务端和 `/api/local/*` 控制接口只监听 `127.0.0.1`，并对本机事件流、接力控制、MCP 客户端与记忆接口执行同源校验，同一网络里的其他设备连不进来。
- macOS 下本机办公室进程运行在工作区 Seatbelt 沙箱中，限制对「文稿」其他目录的读写，并阻止通过 Apple Events / Launch Services 驱动其他应用访问文件。
- API 成员的模型服务会收到当前任务所需的消息、注入的相关团队记忆以及项目/外部工具返回值。本机 Pi 在电脑上推理。外部 MCP 成员认领项目时会收到完整目录路径、当前要求和相关会话历史，它自己的客户端需要有权访问该目录。
- `.office-local/` 已加入 `.gitignore`，不会被提交。

## 我是怎么做的

我想有个地方能看到 AI 成员在做什么，于是用 AI 编程工具把这个想法做成了应用。分享之前，我先自己用了一遍。

## 开发

需要 Node.js 22.19 或更新版本（见 `.nvmrc`）。Three.js 已随项目提供；团队记忆直接复用 Node.js 内置 `node:sqlite`，无额外数据库依赖。

```bash
npm ci
npm run check      # 语法与格式
npm test           # 单元与集成测试
npm start          # 启动本地版并打开工作台（等同双击启动器）
```

| 命令 | 作用 |
| --- | --- |
| `npm run local` | 启动本地版，不自动打开浏览器 |
| `npm run dev` | 开发预览：直接使用未打包的源文件，修改后刷新即可 |
| `npm run test:browser` | 用 Chromium 跑浏览器测试；先执行 `npx playwright-core install --only-shell chromium`，或设置 `CHROMIUM_EXECUTABLE_PATH` 指向已有的 Chrome |
| `npm run test:cli` | 在隔离目录用实际 npm 安装包验证启动与升级后的数据保留 |
| `npm pack` | 在当前目录生成可通过 npx 使用的 CLI 安装包 |
| `npm run pi:install` | 安装本机 Pi 命令行工具（只需一次） |
| `npm run format` | 按 Prettier 规则格式化代码 |
| `npm run build` / `npm run preview` | 生成并预览网站版的正式构建（见下文「网站版」） |

macOS 的本地配置文件是 `~/Library/Application Support/Agent Office/.env.local`。可用 `OFFICE_PORT` 改端口，用 `OFFICE_MODEL_FILE` 指定 Pi 模型文件。

### 项目结构

| 路径 | 内容 |
| --- | --- |
| `启动 Agent Office.command` | macOS 双击启动器 |
| `scripts/local.mjs` / `scripts/local-events.mjs` | 本地版启动、办公室服务与本机 SSE 事件总线 |
| `scripts/agent-studio.mjs` / `scripts/studio-provider.mjs` | 成员档案、模型连接、流式兼容 API 与多轮工具调用 |
| `scripts/coordinator-*.mjs` | Coordinator 任务图规划、项目/MCP 执行、程序校验与跨模型验收 |
| `scripts/channel-handoff.mjs` | 受控群聊 `@` 接力引擎与防环/跳数守卫 |
| `scripts/mcp-client-hub.mjs` / `scripts/office-memory.mjs` | 内置 MCP 客户端（HTTP/stdio）与零依赖 `node:sqlite` 团队记忆/归档 |
| `scripts/pi-*.mjs` | 本机 Pi 与 llama.cpp 的启动和收件处理 |
| `public/index.html` / `public/workspace.js` / `public/agent-studio.js` | 统一办公室、3 标签工作流中心、流式对话、成员设置与成果 |
| `public/message-stream.js` / `public/workflow-templates.js` / `public/v3-extras.js` | 流式思考渲染、工作流模板、按需懒加载的一键建队/回放/工具与记忆面板 |
| `public/scene.js` / `public/scene-geometry.js` / `public/scene-floor.js` / `public/scene-motion.js` | 3D 办公室、家具造型、空间布局与行走路线 |
| `public/scene-links.js` / `public/scene-nav.js` / `public/embed.js` | 协作连线、空间导航与嵌入视图 |
| `public/office.html` / `public/app.js` | 旧版完整办公室页面（网站版仍在使用；本地版会跳转到首页） |
| `worker/` | 办公室 API 与 19 个 MCP 工具；本地版和网站版共用 |
| `macos/` | Mac 原生窗口应用、工作区沙箱与打包脚本（含可选 `--bundle-node`） |
| `tests/` | 单元、集成与浏览器测试 |
| `docs/` | 使用与接入说明 |

## 参与贡献

欢迎提交 Issue 和 Pull Request。提交前请运行 `npm run check` 和 `npm test`；改动界面时，也请运行一次 `npm run test:browser`。

## 网站版（可选）

同一套代码也可以部署成托管网站，供在别处运行的 Agent（例如 Hermes）通过远程 MCP 接入。这需要你自己的托管项目、存储和访问认证。这部分主要供维护者使用，见 [网站版说明](docs/HOSTED.md)。

## 许可

Agent Office 采用 [MIT 许可](LICENSE)。Three.js 与 OrbitControls 同样采用 MIT 许可，见 [licenses/three-LICENSE.txt](licenses/three-LICENSE.txt)。

更新历史见 [CHANGELOG.md](CHANGELOG.md)，产品介绍见 [产品综述（Word）](<docs/Agent Office 产品综述.docx>)。
