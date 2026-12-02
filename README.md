# Agent Office

打开 Agent Office 就能看到团队的 3D 办公室。点工位上的成员，右侧就能聊天、改设置或看文件。要一起改代码，在成员对话里选择项目文件夹，发送任务。办公室会显示谁在处理哪个项目，交付的文档、表格、图表和网页集中在场景下方。

办公室数据保存在本机。本机 Pi、配置模型 API 的成员和通过 MCP 登记的外部成员可以在同一个办公室协作。项目采用 [MIT 许可](LICENSE)。

![成员在 3D 办公室中执行项目任务，场景下方展示交付成果](docs/images/unified-office-2.8.jpg)

<sub>截图来自用于本地验证的独立示例办公室。</sub>

## 快速开始

安装 [Node.js](https://nodejs.org) 22.19 或更新版本，再从 [GitHub Releases](https://github.com/okiexia-ui/agent-office/releases/latest) 下载 Mac App 或命令行安装包。

- **在 Apple 芯片 Mac 上**，打开 `.dmg`，将 `Agent Office.app` 拖到「应用程序」，双击打开。在首次出现的选择器中，选择或新建「文稿」里的一个专用文件夹，点「使用这个工作区」。
- **通过命令行启动**，下载 `okiexia-ui-agent-office-2.16.0.tgz`，在下载目录运行下面的命令。第一次启动会记住所选工作区，之后直接运行 `agent-office` 即可。

```sh
npm install --global ./okiexia-ui-agent-office-2.16.0.tgz
agent-office --workspace "$HOME/Documents/Agent Office"
```

CLI 会打开浏览器。默认地址是 <http://127.0.0.1:3080/>，自定义端口以终端输出为准。按 Ctrl+C 停止服务。第一次使用可以在「创建 Agent」中添加成员，再点工位聊天或派任务。

### 工作区和办公室数据

工作区用来放允许成员处理的项目和文件，例如 `Documents/Agent Office/客户报告`。在 macOS 上，App 和本机办公室服务启动后，只能读写「文稿」内选中的子目录及其内容。它们仍需使用「文稿」外的应用配置、模型和运行文件。在其他平台，办公室的项目工具也会校验所选目录，操作系统按当前用户权限运行本机程序。外部 MCP 客户端的文件访问权限由客户端自己管理。

成员、任务、对话、模型连接和成果保存在独立的办公室数据目录，新安装默认为 `~/.agent-office/pi/office`。Mac App 和 CLI 共用工作区与办公室选择。如果旧办公室在「文稿」里、位于新工作区之外，升级前先停止旧服务，再将含有 `state.json` 的整个办公室目录复制到应用支持目录。[Mac 迁移步骤](docs/APP.md#迁移已有办公室)

| 选项 | 用途 |
| --- | --- |
| `--workspace <路径>` | 选择并记住「文稿」里的工作区，可在已有父目录下新建文件夹 |
| `--use-existing <路径>` | 打开并记住含 `state.json` 的已有办公室 |
| `--data-dir <路径>` | 仅本次使用指定的办公室数据目录 |
| `--no-open` | 在终端显示地址，适合手动打开浏览器 |
| `--port 3090` | 使用指定端口，传 `0` 可自动选择空闲端口 |
| `--help`、`--version` | 查看用法或版本 |

### 派单和晨报

点 3D 工位可查看成员正在执行、排队和待验收的任务。点「继续派单」可以再安排工作，成员会先领取高优先级任务，同级按派发顺序领取。

在场景下方点「查看全部 → 晨报」，点「排一期晨报」，选择本期截止时间以及选题、编排、审核和投递成员。每次审核都对应一个稿件版本。投递失败可以单独重新分派，取得渠道回执后才计为送达。[晨报接入与重试](docs/WORKSPACE.md#晨报)

### 用 Coordinator 运行一个目标

在本机工作台点「目标」，用一句话说明交付物并设置本次总 token 预算。Coordinator 会列出任务图，显示每项任务的执行成员、依赖、验收标准、尝试上限和预算。点「批准计划并执行」后，成员按依赖接力。程序先检查产出，另一种模型再做独立验收。全部通过后，你可以查看最终稿，点「验收并交付」并下载 Markdown。

办公室需要至少两种实际可用的模型。自带 Coordinator 使用现有成员的模型连接进行规划、执行和验收。每分钟的恢复扫描和可执行任务的选择均在本机完成。[Coordinator 运行与接口](docs/WORKSPACE.md#coordinator-目标)

### 从源码启动

下载或克隆仓库，在项目目录运行 `npm ci`、`npm start`。Mac 上请把源码放在所选工作区内或「文稿」以外，例如 `~/Developer/agent-office`。也可双击「启动 Agent Office.command」，首次启动时会安装依赖。独立窗口版的构建和使用方法见[应用说明](docs/APP.md)。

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

- **在项目里工作**　选成员，在「对话 → 项目任务」里挑文件夹并描述目标。本机 Pi 和支持工具调用的 API 模型可以在目录里读写文本，界面按轮次显示实际操作和逐文件差异。外部 MCP 成员通过自己的客户端认领任务并回报进度和结果。[项目任务说明](docs/WORKSPACE.md#本机项目工作台)
- **编辑成员**　点工位或成员列表后选「设置」。每位成员都能换到空闲工位，并在「外观」里挑选 3D 形象的头饰、眼镜、颈饰和脸色。Pi 可以改名称、职责和工作指令。工作室成员还可切换模型连接。外部成员可改办公室显示名、职责、颜色、启用状态和办公室说明。
- **群聊与成果**　在群聊里 @ 负责人，或私聊时指定交付形式。点场景下方的成果即可放大、预览和下载。点「一起群聊」返回公共频道。
- **成员文件与电脑操作**　本机 Pi 及使用 Pi 的自建成员在「文件」中提供资料上传、浏览和下载。回到「对话」可以让它制作 Office 文档或操作配置好的网页。其他成员的「文件」会列出它发布的成果。[成员文件与电脑操作](docs/LOCAL-PI.md#pi-的成员文件和电脑操作)

## 数据与隐私

- 本地启动器将工作区选择和默认办公室数据保存在用户目录下的 `.agent-office/`。模型密钥保存在所选办公室的工作室配置里，文件只有当前用户可读，界面只显示「已配置」。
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

macOS 的本地配置文件是 `~/Library/Application Support/Agent Office/.env.local`。可用 `OFFICE_PORT` 改端口，用 `OFFICE_MODEL_FILE` 指定 Pi 模型文件。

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
