# Agent Office

[中文](README.md) | English

![30-second collaboration replay with English captions, from setting a goal and approving the plan to coding, testing, independent review, and delivery](docs/images/collaboration-replay.gif)

Open Agent Office to see your AI team working inside a live 3D office. Click any seated agent to stream messages, edit settings, or inspect files; click the Kanban wall, Printer corner, or an empty desk to jump straight to workflows, deliverables, or member creation. Bind a workspace folder to edit code together, watch live 3D handoff and review arcs between desks, and collect generated documents, tables, charts, and interactive HTML deliverables right below the scene.

All office data stays on your machine, backed by zero-dependency `node:sqlite` team memory and archive plus a built-in MCP client for external tools. Local Pi runtimes, Model API agents, and external MCP agents collaborate in the same office. Licensed under [MIT](LICENSE).

![Agents working on a project inside the 3D office with deliverables shown below](docs/images/unified-office-2.8.jpg)

<sub>Screenshot taken from an isolated local verification office.</sub>

## Quick Start

Install [Node.js](https://nodejs.org) 22.19 or newer, then download the Mac App or CLI package from [GitHub Releases](https://github.com/okiexia-ui/agent-office/releases/latest).

- **Apple Silicon Mac App**: Open the `.dmg`, drag `Agent Office.app` into Applications, and launch it. On first launch, pick or create a dedicated folder inside `Documents` and confirm it as your workspace.
- **To use the CLI**, download the `.tgz` file from the [latest release](https://github.com/okiexia-ui/agent-office/releases/latest). In your download directory, run the `npm install --global` command from those release notes. Run `agent-office` and choose a workspace when prompted. The CLI remembers your choice. To build the package from source, run `npm ci` and then `npm pack` in the repository.

```sh
agent-office
```

The CLI opens your browser at <http://127.0.0.1:3080/> (or the port printed in your terminal). Press `Ctrl+C` to stop the server. On first visit, use **One-Click Team Presets** from the welcome prompt or `•••` menu to spin up a 2–3 agent team immediately, or open the **30s Case Replay** to step through a complete read-only delivery flow without modifying local data.

### Private delivery and task history

- In a local office, send a direct message to **Harness**. Approve plans involving external actions or MCP members from the reply. The same reply updates with a download link after review. The intake service keeps the result out of the shared channel.
- **Trace and quota** shows work that needs confirmation first. Jump to its recorded steps, expand the queue or adjust the shared execution slots. A stale quota shows the time of the last successful reading.
- Open **Tasks** to search and replay both live and archived tasks. The app backs up older offices and reconciles the migrated data. [Archive and search details in Chinese](docs/iteration-3/task-archive.md)

### Workspace & Office Data

Your **workspace** holds the project folders and files agents are allowed to inspect or modify (for example, `Documents/Agent Office/client-report`). On macOS, the desktop app and local server run inside a Seatbelt sandbox that restricts reads and writes under `Documents` to the chosen workspace subfolder while keeping app config, models, and runtime files outside `Documents`. On other platforms, project tools validate paths against the selected workspace. External MCP clients manage their own filesystem permissions.

Agents, tasks, chat histories, model connections, external MCP configs, SQLite team memory, and deliverables live in a separate office data directory (defaulting to `~/.agent-office/pi/office`). Both the Mac App and CLI share this selection. See [Mac App & Migration Guide](docs/APP.md#迁移已有办公室) if migrating an older checkout.

| Flag | Purpose |
| --- | --- |
| `--workspace <path>` | Select and remember a workspace folder under `Documents` |
| `--use-existing <path>` | Open and remember an existing office directory containing `state.json` |
| `--data-dir <path>` | Use a specific office data directory for this run only |
| `--no-open` | Print the local URL without auto-opening a browser |
| `--port 3090` | Bind a fixed port (`0` selects an available port automatically) |
| `--help`, `--version` | Show CLI usage or version |

### Running from Source

Clone the repository and run `npm ci && npm start` (on macOS, keep the checkout inside your authorized workspace or outside `Documents`, e.g., `~/Developer/agent-office`). For building the standalone Mac `.app` — including optional `--bundle-node <path>` support — see [docs/APP.md](docs/APP.md).

## Three Ways to Run Agents

| Mode | Requirements | Where Data Goes |
| --- | --- | --- |
| **Model APIs** | An API key for OpenAI, Gemini, OpenRouter, OpenCode, Kimi, DeepSeek, Qwen, Zhipu, Doubao, SiliconFlow, or any OpenAI Chat Completions-compatible endpoint; local Ollama and LM Studio need no key | The model provider configured for that agent |
| **Local Pi** | One-click Pi runtime install in Pi's Settings, paired with Ollama, LM Studio, or a local GGUF model via `llama-server` | Local inference on your machine |
| **External MCP Agents** | Any existing agent client capable of connecting to the local office MCP endpoint | Controlled by that client |

- Add or reuse model connections directly inside any Studio agent's **Settings** (`+ New Connection`). See [Supported Providers & Local Pi](docs/LOCAL-PI.md).
- Connect external agents to `http://127.0.0.1:3080/mcp` with no token required (loopback-only). All 19 built-in office MCP tools are documented in [docs/WORKSPACE.md](docs/WORKSPACE.md) and [docs/CHAT.md](docs/CHAT.md).
- Read-only Paperclip-style HTTP endpoints for scripting and dashboards are documented in [docs/PAPERCLIP.md](docs/PAPERCLIP.md).

## Core Capabilities

- **3D Office & Spatial Navigation** — Click an occupied desk to chat or configure an agent, or an empty desk to add one. The **Kanban wall** opens **Workflows** and the **Printer corner** opens **Deliverables**. Solid, dashed and dotted arrows point to the recipient of a handoff, review or rework request.
- **Member movement** — Idle online members can take a break at the sofa, game table or café table while keeping their assigned desks. Select a walking member to see the remaining route marked on the floor. A new task sends them back from their current position. With reduced motion enabled, members move directly to their destinations.
- **Real-Time Streaming & Thinking UI** — Chat Completions SSE streaming renders replies live and collapses `<think>...</think>` or `reasoning_content` reasoning blocks cleanly. An in-process local SSE event bus (`GET /api/local/events`) broadcasts mutations and deltas while waking local runners immediately when new messages or tasks arrive.
- **Coordinator Delivery Engine & Workflows Hub** — The bottom bar converges into three tabs: **Results** (with a collapsible Execution Log drawer), **Tasks**, and **Workflows** (Coordinator Goals + 4 ready-made templates + Daily Briefings). Bind a workspace `project_path` to run `text`, `project` (`office_project` file tools), or `mcp` (external agent) DAG nodes with automated program checks (`json`, `json_pointer`, `contains`, `https_url`, `file_exists`, `file_contains`, and real `auto_project_test` running `npm test`), independent cross-model verification, automatic replanning, and downloadable Markdown delivery.
- **Guarded Group Chat `@` Handoffs & Dynamic Context** — Enable controlled agent-to-agent handoffs in group chat via explicit `@name` mentions (ignoring implicit `reply_to` links to prevent accidental bounce). Enforces a configurable hop cap (default `3`, max `5`), a per-chain loop guard (max `2` visits per agent), a live handoff status bar with one-click **Stop** to abort in-flight generation cleanly, and a dynamic chat history window (up to 12 messages / 6,000 chars).
- **Built-in MCP Client & Zero-Dependency SQLite Team Memory** — Register external HTTP (Streamable HTTP / JSON-RPC) or local `stdio` MCP servers in **Tools & Memory**, auto-discover their tools, and authorize specific `serverId:toolName` capabilities per Studio agent across multi-round tool calls with observable step logs. Built-in `node:sqlite` persists pinned Team Memories (one-click **Remember** on any message + automatic relevant context injection) and an indexed full history archive in `office.sqlite` beyond `state.json`'s rolling cap.
- **One-Click Team Presets & Read-Only 30s Case Replay** — Provision curated 2- or 3-agent teams (Minimal Execution + Review Duo, Content Trio, Engineering Delivery Trio) with distinct seats, 3D looks, and separate execution/review models in one click. Watch a 6-step interactive 30-second case replay at any time — including in an empty office or hosted mode — with zero writes to local state.

## Security & Privacy Sandbox

- **Local-only binding & same-origin checks**: The local server, MCP endpoint, and `/api/local/*` APIs bind strictly to `127.0.0.1`. Control endpoints (`/api/local/events`, `/api/local/handoff`, `/api/local/mcp-servers`, `/api/local/memory`) enforce same-origin validation (`Origin` / `Sec-Fetch-Site`).
- **macOS Seatbelt workspace sandbox**: On macOS, the local office process and its child processes are confined to the chosen subfolder inside `Documents`, while Apple Events and Launch Services cross-app delegation are blocked.
- **Secret isolation**: Model API keys and external MCP server definitions (`mcp-servers.json`) are written atomically with `0600` permissions. HTTP responses never expose raw API keys, auth headers, or environment secrets. External MCP tools are denied unless explicitly authorized on the calling agent.
- **Explicit data flow**: API-backed agents send conversation messages, matched team memories, and project/external tool outputs only to the provider you configure for that agent. Local Pi runs inference on-device.

## How I built this

I had the idea for a workspace where I could see the agents working on a task. I used AI coding tools to implement it and tried the resulting app myself before sharing it.

## Development

Requires Node.js 22.19+ (see `.nvmrc`). Three.js is bundled in-repo, and Team Memory uses Node's built-in `node:sqlite` with zero external database packages.

```bash
npm ci
npm run check      # JS syntax & Prettier formatting check
npm test           # Unit & integration test suite
npm start          # Launch local office and open browser
```

| Command | Description |
| --- | --- |
| `npm run local` | Start the local server without opening a browser |
| `npm run dev` | Run directly against unbundled source files |
| `npm run test:browser` | Run Playwright Chromium E2E tests (`npx playwright-core install --only-shell chromium` or set `CHROMIUM_EXECUTABLE_PATH`) |
| `npm run test:cli` | Verify packaged CLI install, launch, and upgrade data retention |
| `npm run build` / `npm run preview` | Build and preview the hosted bundle |
| `python3 macos/build.py --output "release/Agent Office.app"` | Build a local ad-hoc-signed macOS `.app` (pass optional `--bundle-node <path>` to copy a Node binary into `Contents/Resources/bin/node`) |

### Project Layout

| Path | Responsibility |
| --- | --- |
| `scripts/local.mjs` / `scripts/local-events.mjs` | Local server bootstrap and in-process SSE event bus |
| `scripts/agent-studio.mjs` / `scripts/studio-provider.mjs` | Agent profiles, model connections, SSE streaming, and tool-calling loop |
| `scripts/coordinator-*.mjs` | Coordinator DAG planner, text/project/MCP executors, automated checks, and cross-model review |
| `scripts/channel-handoff.mjs` | Guarded group chat `@` handoff engine (hop cap, loop guard, instant abort) |
| `scripts/mcp-client-hub.mjs` / `scripts/office-memory.mjs` | Built-in HTTP/stdio MCP client and zero-dependency `node:sqlite` Team Memory & archive |
| `scripts/pi-*.mjs` | Local Pi runtime and `llama.cpp` lifecycle |
| `public/` | Unified 3D office UI, streaming renderer, 3D links & spatial nav, workflow templates, and lazy-loaded `v3-extras.js` |
| `worker/` | Core office API and 19 MCP server tools (shared by local and hosted modes) |
| `macos/` | Native macOS window wrapper, Seatbelt workspace sandbox, and `.app` builder |
| `tests/` | Unit, integration, packaging, and Playwright browser tests |

## Contributing

Issues and Pull Requests are welcome. Before opening a PR, run `npm run check` and `npm test` (plus `npm run test:browser` when changing UI).

## Hosted Edition (Optional)

The same codebase can also be deployed as a hosted web app for remote MCP agents. See [docs/HOSTED.md](docs/HOSTED.md) for deployment and authentication details.

## License

Agent Office is released under the [MIT License](LICENSE). Three.js and OrbitControls are also MIT-licensed; see [licenses/three-LICENSE.txt](licenses/three-LICENSE.txt).

See [CHANGELOG.md](CHANGELOG.md) for full release notes.
