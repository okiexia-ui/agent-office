# 第四轮 Mac 安装版验收

**第一阶段结论（2026-12-21，新加坡时间）**　基线可打包，临时签名和隔离启动器冒烟通过。安装版双流程尚未验收。当前账号不能安全开窗，未创建账号、未启动 OfficeWindow，原生任务号、截图、下载件和逐树回执均待补。

## 基线与预演

在 arm64 Mac、macOS 26.6.2、Node 24.14.0、npm 11.9.0 上，`main` 与本分支起点均为 `1c2179b`（3.0.1）。包由源码直接生成，未构建或提交 `dist/`。

| 检查 | 本次实测 |
| --- | --- |
| `npm ci --no-fund --no-audit` | 成功，安装 8 个包 |
| `npm run check` 及对两个新脚本分别运行 `node --check` | 语法和格式检查通过 |
| `python3 macos/build.py --output "$APP"` | 成功，`WorkspaceSandbox.c:25` 有 1 条既有 `sandbox_free_error` 弃用警告 |
| `codesign --verify --deep --strict --verbose=2 "$APP"` 和 `codesign -dv "$APP"` | 有效，满足指定要求。标识为 `local.agentoffice.desktop`，仅 ad hoc 签名，未做公证 |
| `node macos/smoke.mjs "$APP"`（下述账号路径替身） | 通过。实际编译 C 助手，运行包内 CLI 和服务，覆盖复用、数据连续性、重启与安全停止。有 SQLite 实验性提示 |
| `node macos/round4.mjs "$APP"` | 如期退出 2，列出 B 两个模板、C 回执读取、D 模板分流未就绪。未开窗 |
| 当前分支单文件 Chrome 回归 | 6 项，1 通过、0 失败、0 取消、5 跳过。通过的是旧模板自检，验证模拟模型、实际项目工具、沙箱内 npm test 退出码 0 和下载 |
| 临时源码副本的接口预演 | 最终 6 通过、0 失败、0 取消、0 跳过。B `23fd012`，C `4586674`，D 为开发中副本（engine、runtime、scheduler 的 Git blob 前缀依次为 `0cd7563`、`dce6775`、`9c4d5d6`）。预演未合并分支、未打开安装版。冲突用例初次误匹配审批提示，改为等待 `needs_attention` 并核对实际原因后重跑 |

基线包的 `Contents/Resources/build.json` 中 `runtimeSHA256` 为 `fca4292d3162962bf136b459101255e1d3f67656120c0b108cc6e313026b81c3`，`configuredProject` 为 `null`。集成后应重新记录提交和摘要。

### 为什么不能在主人账号开窗

- `macos/DocumentsWorkspace.swift` 的 `choose()`（39–53 行）用 `getpwuid(getuid()).pw_dir` 构造 Documents、`.agent-office/workspace-location.json` 和应用支持目录中的 `workspace.bookmark`，可直接恢复已有授权。`activate()` 在施加沙箱**之前**调用 `persistSelection()`（107–130 行），会写回这两份记录。选一个新目录仍可能覆盖原授权。
- `macos/OfficeWindow.swift` 在启动时激活窗口，使用默认 WebKit 存储（34–50 行），再把助手的 `HOME` 和 `OFFICE_WORKSPACE_ROOT` 设回账号目录及所选目录（247–253 行）。`macos/start-office.cjs` 还会从该账号的 Application Support 读配置、写日志。仅复制 App、改端口或设置三个 OFFICE 目录均无法隔离这些路径。
- 本机把 `HOME` 设为 `mktemp -d` 后，Swift 的 `getpwuid(getuid()).pw_dir == HOME` 为 false。Node 的 `os.userInfo().homedir === process.env.HOME` 为 false，`os.homedir() === process.env.HOME` 为 true。`dscl . -list /Users UniqueID` 筛选 500 到 64999 的本地账号仅见当前 UID 501。脚手架拒绝当前登录账号的检查通过。
- `macos/smoke.mjs` 也用 `os.userInfo().homedir` 定位文稿，`scripts/workspace-location.mjs` 和 `workspace-sandbox.mjs` 会校验真实父子关系。仅设置 `AGENT_OFFICE_SMOKE_WORKSPACE_PARENT` 到文稿外不可行。本次用 `NODE_OPTIONS=--import=…` 在 smoke 及其 Node 子进程中仅替换账号主目录返回值，指定不可用的真实 CLI 路径。`--smoke` 封装同一操作，未修改包、原 smoke、断言或系统账号。未验证原生选择器和真实书签。
- 直接导入包内 `scripts/project-test-sandbox.mjs`，`unattendedTestRunner()` 给出 `sandboxed: true`。用临时目录和包内 `workspace-sandbox.sb` 经 `sandbox-exec` 再测返回 `null`。仍须从窗口验证拒绝自动测试的提示以及 CLI 复用后的真实结果。

**最小可行办法**　在已有、干净、关闭 iCloud 文稿同步的专用标准账号登录独立图形会话，使用该账号自己的源码副本、临时包和文稿。本机未发现此类现成账号。若要在这台 Mac 原生验收，需要主人先决定是否提供临时标准账号。也可在已有隔离 macOS 虚拟机中预演，须另列环境。保持 Swift 和主人所有授权不变。

## 同一候选提交复测

在仓库根目录运行。第一组不会启动原生界面，建议使用 Node 24。单文件 Chrome 命令直接测源码，不会触发 `npm run build`。

```sh
git rev-parse HEAD
npm ci
APP="$(mktemp -d)/Agent Office.app"
python3 macos/build.py --output "$APP" &&
  codesign --verify --deep --strict --verbose=2 "$APP" &&
  node macos/round4.mjs "$APP" --smoke &&
  node macos/round4.mjs "$APP" --check
cat "$APP/Contents/Resources/build.json"
CHROMIUM_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  node --test --test-concurrency=1 tests/browser/round4.test.mjs
```

预检只核对签名、模板与运行时接口、相关源码一致性。缺依赖会退出 2，浏览器测试按缺项标记“未就绪”。进入原生验收前须确认预检成功，浏览器无失败、取消或跳过。集成负责人另跑计划中的全量回归。

仅在专用账号内运行下一行。将示例短名替换为测试账号的实际短名。脚手架要求本机控制台 UID 大于 501 且匹配指定账号，主目录和文稿无重定向，并且没有旧偏好、书签、应用支持目录、WebKit 数据或云文稿路径。门禁拒绝时保留原文件，不要删除它们来绕过检查。

```sh
R4_TEST_ACCOUNT=officeqa node macos/round4.mjs "$APP"
```

脚手架打印临时证据目录、须授权的 `Documents/Round4-…` 和项目 `search`。选择器只授权本轮目录，项目绑定其下的 `search`，让两棵树能在工作区内作为同级目录创建。服务与模拟 API 只用动态回环端口，`OFFICE_HOME`、`OFFICE_DATA_DIR`、`OFFICE_BACKUP_DIR` 各自独立。子进程采用白名单环境，限制 Node fetch 的目标以避开欢迎页的模型探测。甲组、乙组、复核组使用不同的模拟模型，团队编程使用 CLI 替身和真实的项目 MCP 工具。不要连接真实账号、启动 Pi 或关闭沙箱。

### 窗口操作与判定

首单、审批和终验均在 **OfficeWindow** 内操作。终端只负责准备环境、控制连接、按相同请求标识重投和取证。每步输入 `snapshot`，另存窗口截图，下载件只保存到本轮工作区。每次新增目标都从“目标与流程”进入，不复用上一次的提交。

1. **冷启动拒绝**　选“并行编程”，填入 `编程目标.txt` 的内容并绑定 `search`，批准计划。核对自动测试明确说明无法隔离，未返回成功退出码，不能交付。记录截图和检查回执。在测试窗口按 ⌘Q，若有提示选择停止并退出，勿留后台。终端输入 `cli`，由包内 CLI 先启动服务再运行窗口。确认同一目标仍可见，新快照的实例 ID 改变且 `desktopRuntime` 为空。若报办公室或工作区不符，停止验收，不操作其他服务。
2. **招标整理**　选 `tender`，在预设目标后粘贴 `招标摘录.txt`，生成并批准纯文本计划。核对第 1、3 页两处截止日并列，第 2 页营业执照资格和第 4 页缺少的授权委托书均有出处。待终验后在截止时间处填“经核实，以第3页补充通知为准，2027年3月9日 15:00 截止。”，保留缺件待确认。点“确认补充并提交复核”，确认新标准包含补充内容，再批准、独立复核、终验。下载招标清单、待确认项和邮件草稿。清单保留原文和确认依据，待确认项仍有缺件，草稿标明未发送。
3. **并行编程和有回执的重启**　终端输入 `hold`。新建 `parallel-code`，不选项目应无法提交，再绑定 `search`，按样例批准。待终端显示 guard、fallback 都已写入，取快照后输入 `release`。两棵树分别修改 search.mjs、preview.mjs 并新增空结果回归测试。待终验时取快照，退出测试窗口，再输入 `cli` 和 `replay <目标ID>`。核对原任务、两份回执和文件，回到窗口验收并下载 Markdown。再次重投应只有一次交付。每次重启前后对比任务 ID、尝试号、目录身份、基线、差异、变更说明、程序检查和审核意见。每棵树均要求 `current=true`、沙箱测试退出码 0、执行与审核模型不同。原项目及未提交的 notes.txt 必须保持不变。
4. **同目录争用**　另开一单，先输入 `hold guard`，仅暂停 guard 的模拟响应。等 fallback 成功、重型位有余量，取快照找到 guard 的实际工作树路径。在 Harness 的“编程”面板选团队编程，绑定这棵树，发送本地测试指令 `R4-QUEUE 创建 queue.txt`。确认排队且文件尚不存在，输入 `release` 后才允许出现 queue.txt。保留前后快照和截图。该单会改变工作树，不能沿用改动前的验收回执。
5. **写后断线**　新单前输入 `hold`，两个写入都暂停后输入 `drop`，只中断模拟响应。保持系统网络不变。待本轮结算后取快照，退出窗口，输入 `cli` 再 `replay <目标ID>`。不完整回执应保留文件和差异，等待人工确认，禁止重复写入或交付。第 3 步验证的是已有完整回执时可继续终验，不覆盖写入至回执落盘之间的所有故障时点。
6. **冲突**　另开并行单，目标填 `R4-CONFLICT 两种方案都修复 search.mjs 空结果`。核对提示指出冲突文件并要求裁决，两个候选和原文件均保留，不能自动合并或交付。

`hold` 期间需在模型请求超时前（120 秒内）放行或断开。完成后退出测试窗口，再输入 `quit`。保留本轮临时证据，不按进程名停止服务，不提交测试数据。若临时目录会被系统清理，先在隔离账号内归档。

## 证据登记

每份 `snapshot-*.json` 记录临时实例、目标与任务、团队编程会话、调度状态、Git 路径、每次尝试的回执及模拟请求事件。`model-events.json` 在退出时生成。快照来自临时服务和磁盘，仍需人工核对窗口来源和下载件。

| 项目 | 候选提交及包摘要 | 目标、任务或会话 ID | 截图、快照、下载件与逐树回执 | 结果 |
| --- | --- | --- | --- | --- |
| 冷启动拒绝与 CLI 复用 | 待补 | 待补 | 待补 | 未运行 |
| 招标整理与逐项复核 | 待补 | 待补 | 待补 | 未运行 |
| 并行编程、重启与终验 | 待补 | 待补 | 待补 | 未运行 |
| 跨入口排队与放行 | 待补 | 待补 | 待补 | 未运行 |
| 写后断线与重投 | 待补 | 待补 | 待补 | 未运行 |
| 冲突待裁决 | 待补 | 待补 | 待补 | 未运行 |
