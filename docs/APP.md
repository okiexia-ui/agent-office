# 安装成应用

## Mac 本地工作台

Apple 芯片 Mac 可从 [GitHub Releases](https://github.com/okiexia-ui/agent-office/releases/latest) 下载 DMG。安装 Node.js 22.19 或更新版本，把 `Agent Office.app` 拖到「应用程序」后双击打开。

### 选择工作区

首次打开时，在系统选择器中进入「文稿」，选一个已有子文件夹，或点「新建文件夹」，再点「使用这个工作区」。例如，选择「文稿/Agent Office」后，可以把要处理的项目放在「文稿/Agent Office/客户报告」。App 会记住这次选择。文件夹被移动、替换，或 CLI 更换了工作区时，按提示重新选择。要主动改用另一目录，可在 App 菜单选「更换工作区…」并按提示重新打开。

在 Mac App 的成员对话里选择项目、上传材料或保存下载文件时，使用授权的工作区。系统会限制本机办公室对「文稿」其他文件的访问。App 还需读写「文稿」以外的办公室数据、运行程序和模型。通过 Apple Events 或 Launch Services 让其他 Mac App 代为操作文件的功能受限。

### 与终端共用办公室

Mac App 和 CLI 共用工作区选择与办公室数据目录。办公室全新安装默认保存在 `~/.agent-office/pi/office`。要在命令行授权工作区，运行 `agent-office --workspace "$HOME/Documents/Agent Office"`。下次从终端启动时直接运行 `agent-office`。遇到多个可用办公室时，根据路径、成员数和最近活动时间选择。

办公室服务在 App 窗口之外运行。由 App 启动时，⌘Q 或关闭窗口会在空闲时停止服务和本机模型。有任务正在执行时，窗口会询问是否保留后台运行。由 CLI 先启动时，同版 App 可以接入使用同一办公室和工作区的服务。退出 App 后可在原终端按 Ctrl+C 停止。菜单里的「Agent Office → 停止办公室服务…」也可用于正常停机。

### 迁移已有办公室

旧源码版或项目绑定版可能把业务数据保存在项目里的 `.office-local/pi/office`。如果该目录落在新工作区之外的「文稿」中，请先迁移，再打开 2.16。已有办公室数据位于可访问目录的用户，可以直接用 `agent-office --use-existing "/已有办公室目录"` 沿用数据。

1. 等正在执行的任务结束，在旧 App 选择「Agent Office → 停止办公室服务…」，或在启动它的终端按 Ctrl+C。
2. 在 Finder 中用 ⌘⇧G 打开原办公室目录。确认里面有 `state.json`，复制整个 `office` 文件夹。在 Finder 中打开或创建 `~/Library/Application Support/Agent Office/`，粘贴为 `Office`。确认新文件的路径为 `~/Library/Application Support/Agent Office/Office/state.json`。如果目标已有办公室，给副本另取名称并在下一步使用那个路径。
3. 使用本机 Pi 的用户可将旧项目的 `.office-local/pi-runtime` 整个复制到 `~/Library/Application Support/Agent Office/pi-runtime`。本地配置放在 `~/Library/Application Support/Agent Office/.env.local`。将 `OFFICE_PI_RUNTIME_DIR` 设置为新运行库的完整绝对路径，核对 `OFFICE_MODEL_FILE`、`OFFICE_LLAMA_BIN` 和自定义的 `OFFICE_PORT`。位于可访问位置的模型和程序可以原地沿用，以前填写的相对路径需改为完整绝对路径。若设置过 `OFFICE_DATA_DIR`，将它改为新的办公室路径。
4. 用从 GitHub 安装的命令行打开并记住副本。

   ```sh
   agent-office --workspace "$HOME/Documents/Agent Office" --use-existing "$HOME/Library/Application Support/Agent Office/Office"
   ```

5. 打开新版 App，在相同工作区内核对成员、任务和模型设置。旧项目文件仍在原位置，需要继续处理的项目可复制到授权工作区，再从成员对话选择新路径。保留原办公室副本，直至核对完毕。

### 升级与回滚数据对账（在副本上运行）

从 2.16 升级到 3.0，或在升级后执行回滚时，可以用仓库内置的 `scripts/reconcile-office-data.mjs` 核对两份办公室数据是否存在成员、任务、会话或成果丢失。**请始终先停止服务并复制两份数据目录，只在副本上运行对账，不要直接指向正在运行的原始数据目录。**

```sh
# 1. 停止办公室服务后，分别复制升级前与升级/回滚后的目录到临时位置
mkdir -p /tmp/office-reconcile
cp -R "$HOME/Library/Application Support/Agent Office/Office-backup-before" /tmp/office-reconcile/before
cp -R "$HOME/.agent-office/pi/office" /tmp/office-reconcile/after

# 2. 在副本上运行对账（只读，不修改两个目录；敏感 API Key 与 MCP 凭据仅输出摘要指纹）
node scripts/reconcile-office-data.mjs /tmp/office-reconcile/before /tmp/office-reconcile/after

# 需要机器可读结果或严格模式（任何新增与字段变更也返回非零退出码）：
node scripts/reconcile-office-data.mjs /tmp/office-reconcile/before /tmp/office-reconcile/after --json
node scripts/reconcile-office-data.mjs /tmp/office-reconcile/before /tmp/office-reconcile/after --strict

# 若 2.16 环境单独保存了 Harness 目录（含 outputs/ 与 log.jsonl），一并在副本上传入：
node scripts/reconcile-office-data.mjs /tmp/office-reconcile/before /tmp/office-reconcile/after \
  --before-harness /tmp/office-reconcile/harness-before \
  --after-harness /tmp/office-reconcile/harness-after
```

报告分别列出两份 `state.json` 的 `schemaVersion`。2.16 没有这个顶层字段，按 `1` 读取；3.0 的 32 人编制写入 `2`，原有的 `version: 1` 保留。只提供 Harness 输出、没有办公室状态时，报告显示「未知」。结构版本升级单独列为差异，不计入丢失项；只改版本时，普通模式通过，`--strict` 返回 `1`。变更后的版本低于变更前时，两种模式均返回 `1`，JSON 报告的 `schemaDowngrade` 为 `true`。

脚本按四类实体汇总数量、双侧缺失 ID 与字段变更。变更后缺少原有 ID、成果正文文件缺失、项目会话轮次减少、凭据清空或存储文件损坏时，退出码为 `1`。核对通过时返回 `0`，参数、目录或结构版本格式错误时返回 `2`。默认忽略成员心跳时间 `lastSeen` 与瞬时状态 `status`，传入 `--include-volatile` 可一并比对。

回滚到 2.16 时，先导出升级后要保留的成果并退出 3.0，再用升级前备份恢复办公室。对账时将升级前备份作为第一个参数，恢复后的副本作为第二个参数。

#### 2.16（含 Harness）与 3.0 数据目录映射

脚本会自动识别目录本身或常见上层目录（如 `Office/`、`office/`、`pi/office/`），并将 2.16 与 3.0 的存储结构统一映射到四类对账对象：

| 对账类别 | 2.16（含可选 Harness）存储来源 | 3.0 新增或兼容存储来源 |
| --- | --- | --- |
| `members`（成员与配置） | `state.json#agents`（含 Harness `harness`/`harness-*` 工位）、`studio/profiles.json`（兼容旧版省略 `enabled` 默认为 `true`）、`studio/usage.json`、`studio/pi-model.json` | 兼容上述全部路径，并纳入 `studio/mcp-servers.json`（外部 MCP 服务）与成员 `mcpTools` 授权 |
| `tasks`（任务与卡片） | `state.json#tasks`、`state.json#briefings`（含 `attempts[].archivedTask`）、`coordinator/coordinator.json`；Harness 侧 `log.jsonl` 任务运行记录 | 兼容上述全部路径，按 `task:`、`briefing:`、`goal:`、`goal-task:`、`harness-run:` 统一编号 |
| `sessions`（会话与记忆） | `state.json#messages`（私聊）、`state.json#channelMessages`（群聊）、`projects/<uuid>.json`（兼容旧版省略 `agentId`/`engine`/`autoTest` 的默认值） | 兼容上述全部路径，并读取 `office.sqlite`（复制至临时目录只读打开，不写 `-wal`/`-shm`）中的 `memories` 团队记忆与 `archive` 历史归档；从 `state.json` 滚动裁剪但保留在 SQLite `archive` 中的消息不误报丢失 |
| `artifacts`（成果与输出） | `state.json#visuals`（同时兼容旧版内联 `content` 与 `objects/office%2Fvisuals%2F<id>.json` 正文）、`state.json#steps`、`files/<成员 ID>/`、`projects/test-evidence/`、`coordinator/coordinator.json` 任务 `artifact`；Harness 侧 `outputs/<run_id>/` | 兼容上述全部路径，并纳入 `office.sqlite` 中已归档的 `visual` / `step`；内联成果迁移到 `objects/` 后按正文 SHA-256 校验，不产生误报 |

核对完成并确认不再需要后，请清理 `/tmp/office-reconcile` 下的临时副本。

### 停用 Harness 2.16 旧服务

先等旧任务结束并退出 Harness.app。3.0 本机办公室服务启动时，会查看当前用户的 `~/Library/LaunchAgents/` 和 launchd 加载状态。若检测到以下服务，工作台会显示对应的停用方法。

| 旧服务 | 在原 `office-harness` 目录中执行 |
| --- | --- |
| 自动接单 `local.agent-office.harness` | 双击「停用自动接单.command」 |
| 3086 监控面板 `local.agent-office.harness.monitor` | 在终端运行 `python3 monitor_service.py disable` |

如需确认，运行 `launchctl print gui/$(id -u)/local.agent-office.harness`，再检查 `launchctl print gui/$(id -u)/local.agent-office.harness.monitor`。停用后两条命令均应报告找不到服务。如果旧脚本因 plist 遗失而拒绝停用，可先用上述命令核对已加载程序的路径确属旧安装，再对对应的服务标识手动执行 `launchctl disable gui/$(id -u)/服务标识` 和 `launchctl bootout gui/$(id -u)/服务标识`。

重新启动 3.0 办公室服务后，已停用且未加载的服务提示会消失，即使旧脚本留下了 plist。确认迁移完成后，可将 `~/Library/LaunchAgents/` 中上述两个同名 plist 移到备份目录，连同 Harness.app 和旧 `.command` 入口一起归档。这些操作均由用户执行。

### 从源码打包

在装有 Xcode 命令行工具、Python 3 和 Node.js 22.19 或更新版本的 Mac 上，从项目根目录运行以下命令。

```sh
npm ci
python3 macos/build.py --output "release/Agent Office.app"
node macos/smoke.mjs "release/Agent Office.app"
```

构建时选择尚不存在的输出路径。App 使用构建机的架构和本机签名，运行程序随 App 提供。配置和日志位于 `~/Library/Application Support/Agent Office`。将 App 放到「应用程序」、「下载」或将要授权的工作区，再打开。

从源码运行 `npm run test:browser` 时，`pi-tools-integration.test.mjs` 需要调用真实 Pi 工具，`project-workbench.test.mjs` 需要 Pi 修改项目文件并恢复会话。工作树没有可选 Pi 运行库时，这两项会计入 `skipped`；可先运行 `npm run pi:install` 再验证。测试结果里的 `cancelled` 单独统计，超过用例总时限也会计入该项。

如需在应用包内随附指定版本的 Node.js 运行时，可额外传入可选参数 `--bundle-node`（不传时构建结果与默认完全一致）：

```sh
python3 macos/build.py --output "release/Agent Office.app" --bundle-node "$(which node)"
```

传入 `--bundle-node <路径>` 后，构建脚本会将该可执行文件复制到 `Contents/Resources/bin/node`（权限 `0755` 并随包 ad-hoc 签名）。本机启动器 `Contents/Resources/start-office.cjs` 在拉起办公室服务（`scripts/local.mjs`）时会优先使用 `Contents/Resources/bin/node` 并将其目录置于子进程 `PATH` 首位，未随附时自动回退到系统 Node。原生桌面入口 `OfficeWindow` 仍按 `Info.plist` 中的 `OfficeNodePath` 或 `/opt/homebrew/bin/node`、`/usr/local/bin/node` 启动 `start-office.cjs`。

## 浏览器安装版（PWA）

Agent Office 可以像应用一样安装（PWA）：出现在主屏幕、程序坞或开始菜单，在独立窗口里打开，没有浏览器地址栏。它打开的仍是你的办公室网站，登录状态、权限和数据都与网页版相同。

本地版启动后，可以在 Mac 的 Safari 中打开 <http://127.0.0.1:3080/>，用「文件」→「添加到程序坞」做成独立窗口。应用窗口打开的是本机服务，所以使用前要先双击启动器（或运行 `npm start`）。本地版不注册离线缓存，下面的离线说明只适用于网站版；Chrome / Edge 是否在本地地址上显示安装按钮，取决于浏览器版本。

## 怎么安装

先在浏览器里打开办公室并完成站点登录，然后：

| 设备 | 操作 |
| --- | --- |
| iPhone / iPad（Safari） | 点底部「分享」→「添加到主屏幕」 |
| Mac（Safari 17 及以上） | 菜单栏「文件」→「添加到程序坞」 |
| Mac / Windows（Chrome、Edge） | 点工作台右上角「安装应用」，或地址栏右侧的安装图标 |
| Android（Chrome） | 点「安装应用」，或菜单里的「安装应用 / 添加到主屏幕」 |

工作台右上角的「安装应用」按钮：在 Chrome / Edge 中直接弹出安装确认；在 Safari 中打开上面的步骤说明。已经以应用方式打开时，这个按钮不会出现。

安装后可以在图标上长按（手机）或右键（电脑）使用快捷入口「协作办公室」。

## 离线与更新

- 打开过的页面在断网时仍能打开，没打开过的页面显示「暂时连不上办公室」，点「重新连接」即可。
- 聊天、成果、任务等数据始终直接请求服务器，从不使用缓存，所以不会看到过期内容；断网期间发送的消息会标记为「发送未确认」，可以在恢复后重试。
- 发布新版本后，应用会在下次打开时自动换成新版本，无需重新安装。
- 页面每次都会先向服务器确认，因此登录过期时会正常跳转到登录页。

## 卸载

- 手机：长按图标 →「删除 App / 卸载」。
- Mac 程序坞：右键图标 →「选项」→「从程序坞中移除」，或在「应用程序」文件夹里删除；Chrome / Edge 安装的应用在 `chrome://apps` 或 `edge://apps` 中卸载。

## PWA 的运行方式

- 应用需要网络才能与伙伴协作；它不会在后台运行 Agent，也不会推送系统通知。
- Agent 仍由你自己的运行环境通过 MCP 接入，安装应用不会启动模型。

## 维护者说明

| 文件 | 作用 |
| --- | --- |
| `public/manifest.webmanifest` | 名称、颜色、图标与快捷入口 |
| `public/icons/*.svg` | 图标源文件；改动后在 macOS 上运行 `npm run icons` 重新生成 PNG |
| `public/offline.html` | 离线提示页 |
| `scripts/service-worker.js` | Service Worker 模板；`npm run build` 写入版本号和预缓存列表，发布为 `/sw.js` |

开发服务器（`npm run dev`）不注册 Service Worker，避免本地调试时读到旧缓存。要验证应用行为，请用 `npm run build && npm run preview`，打开 <http://127.0.0.1:3090/>。
