# Agent Office

打开 Agent Office 就能看到团队的 3D 办公室。点工位上的成员，右侧就能聊天、改设置或看文件。要一起改代码，在成员对话里选择项目文件夹，发送任务。办公室会显示谁在处理哪个项目，交付的文档、表格、图表和网页集中在场景下方。

办公室数据保存在本机。本机 Pi、配置模型 API 的成员和通过 MCP 登记的外部成员可以在同一个办公室协作。项目采用 [MIT 许可](LICENSE)。

![成员在 3D 办公室中执行项目任务，场景下方展示交付成果](docs/images/unified-office-2.8.jpg)

<sub>截图来自用于本地验证的独立示例办公室。</sub>

## 快速开始

安装 [Node.js](https://nodejs.org) 22.19 或更新版本。在终端运行以下命令，启动完成后默认浏览器会打开 3D 办公室。

```sh
npx --yes @okiexia-ui/agent-office@latest
```

浏览器默认打开 <http://127.0.0.1:3080/>。第一次可在「创建 Agent」中添加成员，再点它的工位聊天或派任务。终端按 Ctrl+C 可停止服务。升级时先停止正在运行的版本，再执行同一条命令。全新安装默认将成员、任务、对话及成果保存在用户目录下的 `.agent-office/pi/office/`，从不同工作目录启动或更换 npm 缓存都会打开同一份数据。

如果手里是下载的 npm 安装包，也可以用它直接启动：

```sh
npx --yes --offline --package="./okiexia-ui-agent-office-2.14.0.tgz" agent-office
```

### 继续使用已有办公室

从源码版切换时，先停止旧服务，在原项目目录运行一次：

```sh
npx --yes @okiexia-ui/agent-office@latest --use-existing "./.office-local/pi/office"
```

从 2.13 起，CLI 和 Mac App 共用上次选择的办公室。首次发现多份已有数据时，按路径、成员数和最近活动选一次即可。请保留原目录，成员、任务和成果继续原地保存。如果之前自定义过 `OFFICE_DATA_DIR`，请传入实际包含 `state.json` 的目录。

| 选项 | 用途 |
| --- | --- |
| `--no-open` | 在终端显示地址，适合手动打开浏览器 |
| `--port 3090` | 使用指定端口，传 `0` 可自动选择空闲端口 |
| `--data-dir <路径>` | 仅本次使用指定的办公室数据目录 |
| `--help`、`--version` | 查看用法或版本 |

### 派单和晨报

点 3D 工位可查看成员正在执行、排队和待验收的任务。点「继续派单」可以再安排工作，成员会先领取高优先级任务，同级按派发顺序领取。

在场景下方点「查看全部 → 晨报」，点「排一期晨报」，选择本期截止时间以及选题、编排、审核和投递成员。每次审核都对应一个稿件版本。投递失败可以单独重新分派，取得渠道回执后才计为送达。[晨报接入与重试](docs/WORKSPACE.md#晨报)

### 用 Coordinator 运行一个目标

在本机工作台点「目标」，用一句话说明交付物并设置本次总 token 预算。Coordinator 会列出任务图，显示每项任务的执行成员、依赖、验收标准、尝试上限和预算。点「批准计划并执行」后，成员按依赖接力。程序先检查产出，另一种模型再做独立验收。全部通过后，你可以查看最终稿，点「验收并交付」并下载 Markdown。

办公室需要至少两种实际可用的模型。自带 Coordinator 使用现有成员的模型连接进行规划、执行和验收。每分钟的恢复扫描和可执行任务的选择均在本机完成。[Coordinator 运行与接口](docs/WORKSPACE.md#coordinator-目标)

### 从源码启动

下载或克隆仓库，在项目目录运行 `npm ci`、`npm start`。Mac 用户也可双击「启动 Agent Office.command」，首次启动时会安装依赖。Mac 独立窗口版的构建和使用方法见[应用说明](docs/APP.md)。

用压缩包时，macOS 可能提示无法验证开发者：右键点启动文件，选「打开」即可。工作台默认地址是 <http://127.0.0.1:3080/>；想先看看效果，可以打开 <http://127.0.0.1:3080/?demo=1>，那里用的全是示例数据。

## 让成员工作的三种方式

| 方式 | 需要什么 | 内容发往哪里 |
| --- | --- | --- |
| **模型 API** | 一个 API Key：OpenAI、Gemini、OpenRouter、OpenCode、Kimi、DeepSeek、通义千问、智谱、豆包、硅基流动，或任何兼容 Chat Completions 的服务；本机的 Ollama、LM Studio 不需要 Key | 你为这位成员选择的模型服务 |
| **本机 Pi** | 在 Pi 的「设置」里安装一次 Pi 运行环境（或运行 `npm run pi:install`），再选模型：正在运行的 Ollama / LM Studio，或一个 GGUF 文件（需要 llama.cpp 的 `llama-server`） | 本机模型，浏览器可访问你配置的站点 |
| **你已有的 Agent** | 能连接本机办公室 MCP 的 Agent 客户端 | 由该客户端自己决定 |

- 创建成员，或点已有工作室成员的「设置」，在「模型」旁点「＋ 新连接」。选好服务商、模型并保存，可以在同一处测试和复用该连接。各服务的地址见 [支持的模型服务](docs/LOCAL-PI.md#支持的模型服务)。
- 本机 Pi 的配置见 [本机配置与使用](docs/LOCAL-PI.md)。
- 已有的 Agent 连接 `http://127.0.0.1:3080/mcp` 即可加入办公室，不需要令牌，因为这个地址只接受本机连接。可用的 19 个工具见 [工作台与 MCP](docs/WORKSPACE.md) 和 [Agent Chat 接入](docs/CHAT.md)。
- 需要从脚本查询任务或成员时，可使用 Paperclip 风格的只读 HTTP 接口。支持的路径、状态映射和调用示例见 [Paperclip 接口对照](docs/PAPERCLIP.md)。

## 你可以做什么

- **在项目里工作**　选成员，在「对话 → 项目任务」里挑文件夹并描述目标。本机 Pi 和支持工具调用的 API 模型可以在目录里读写文本，界面按轮次显示实际操作和逐文件差异。外部 MCP 成员通过自己的客户端认领任务并回报进度和结果。[项目任务说明](docs/WORKSPACE.md#本机项目工作台)
- **编辑成员**　点工位或成员列表后选「设置」。每位成员都能换到空闲工位。Pi 可以改名称、职责和工作指令。工作室成员还可切换模型连接。外部成员可改办公室显示名、职责、颜色、启用状态和办公室说明。
- **群聊与成果**　在群聊里 @ 负责人，或私聊时指定交付形式。点场景下方的成果即可放大、预览和下载。点「一起群聊」返回公共频道。
- **成员文件与电脑操作**　本机 Pi 及使用 Pi 的自建成员在「文件」中提供资料上传、浏览和下载。回到「对话」可以让它制作 Office 文档、操作配置好的网页，或用 Mac 原生应用处理指定文件。其他成员的「文件」会列出它发布的成果。[成员文件与电脑操作](docs/LOCAL-PI.md#pi-的成员文件和电脑操作)

## 数据与隐私

- CLI 默认把数据保存在用户目录下的 `.agent-office/`。源码启动器默认使用项目里的 `.office-local/`。模型密钥保存在所选办公室的工作室配置里，文件只有当前用户可读，界面只显示「已配置」。
- 工作台和 MCP 只监听 `127.0.0.1`，同一网络里的其他设备连不进来。
- API 成员的模型服务会收到当前任务所需的消息。项目工具读到的文件片段、搜索结果等也会随工具调用送到所选模型服务。本机 Pi 在电脑上推理。外部 MCP 成员认领项目时会收到完整目录路径、当前要求和相关会话历史，它自己的客户端需要有权访问该目录。
- `.office-local/` 已加入 `.gitignore`，不会被提交。

## 开发

需要 Node.js 22.19 或更新版本（见 `.nvmrc`）。Three.js 已随项目提供。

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

两种启动方式都会读取项目根目录的 `.env.local`，比如用 `OFFICE_PORT` 改端口、用 `OFFICE_MODEL_FILE` 指定 Pi 模型；环境变量里已有的设置优先。

### 项目结构

| 路径 | 内容 |
| --- | --- |
| `启动 Agent Office.command` | macOS 双击启动器 |
| `scripts/local.mjs` | 本地版启动：办公室服务、成员运行、可选的本机 Pi |
| `scripts/agent-studio.mjs` / `scripts/studio-provider.mjs` | 成员档案、模型连接和兼容 API 调用 |
| `scripts/pi-*.mjs` | 本机 Pi 与 llama.cpp 的启动和收件处理 |
| `public/index.html` / `public/workspace.js` / `public/agent-studio.js` | 统一办公室、群聊与私聊、成员设置和成果 |
| `public/office.html` / `public/app.js` | 旧版完整办公室页面（网站版仍在使用；本地版会跳转到首页） |
| `public/scene.js` / `public/embed.js` | 3D 办公室 |
| `worker/` | 办公室 API 与 19 个 MCP 工具；本地版和网站版共用 |
| `tests/` | 单元、集成与浏览器测试 |
| `docs/` | 使用与接入说明 |

## 参与贡献

欢迎提交 Issue 和 Pull Request。提交前请运行 `npm run check` 和 `npm test`；改动界面时，也请运行一次 `npm run test:browser`。

## 网站版（可选）

同一套代码也可以部署成托管网站，供在别处运行的 Agent（例如 Hermes）通过远程 MCP 接入。这需要你自己的托管项目、存储和访问认证。这部分主要供维护者使用，见 [网站版说明](docs/HOSTED.md)。

## 许可

Agent Office 采用 [MIT 许可](LICENSE)。Three.js 与 OrbitControls 同样采用 MIT 许可，见 [licenses/three-LICENSE.txt](licenses/three-LICENSE.txt)。

更新历史见 [CHANGELOG.md](CHANGELOG.md)，产品介绍见 [产品综述（Word）](<docs/Agent Office 产品综述.docx>)。
