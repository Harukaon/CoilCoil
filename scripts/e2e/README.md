# 端到端测试：真实桌面 App + mock 模型

单元测试和类型检查看不到「用户真的点了、Agent 真的调了工具之后」会发生什么。这里把
真实的 CoilCoil 桌面端跑起来，接一个可编排的 mock 模型网关，用 Playwright 像人一样
点界面、打字、发消息，再检查界面和实际效果。除了模型的回答是剧本写好的，其余全是
真的：运行时、工具执行、CDP 桥、内置浏览器、真实网页、真实文件。

## 怎么跑

```bash
npm run build --workspace @coilcoil/desktop   # 跑的是构建产物，改完代码先构建
npm run e2e                                   # 全部场景
npm run e2e -- agent-tab-limit file-diff      # 只跑这几个
```

Linux 服务器上没有屏幕时套一层虚拟显示：`xvfb-run -a npm run e2e`。mac 和 Windows
直接跑。测试默认隐藏窗口、禁止抢焦点，并使用固定 sRGB 色彩配置，避免干扰桌面或受到显示器色彩配置影响。需要观察窗口时，在对应场景的 `launchOptions` 中指定 `hidden: false`。每个场景都用全新的临时数据目录，不碰你自己的 CoilCoil 数据。
有失败时退出码非零；截图路径会打印在最后。

`npm run e2e -- claude-code` 验证原生 Claude 会话。它通过真实 Electron、xterm、PTY 和生命周期 hook 桥接本地 CLI 协议 fixture，不使用用户的 Claude 安装、账号或模型额度。场景覆盖 Workspace 创建、官方标题同步、运行中切换、后台任务保活、空闲退出、按原 ID 恢复、原生 fork 后的输入绑定，以及桌面与远程视图的独立生命周期。列表只展示 Coil 启动并登记的 Claude 会话：测试会在同一官方配置目录预置外部会话，验证其标题始终不进入列表，同时确认普通 Coil 会话、原生旧会话和 fork 后的新会话可以并列保留。

`npm run e2e -- claude-code-default-profile` 单独验证默认配置继承：在隔离 HOME 内预置已初始化的 `~/.claude.json` 和未初始化的 `~/.claude/.claude.json`，检查实际 PTY 没有被注入默认 `CLAUDE_CONFIG_DIR`，仍读取原来的初始化状态，而且两份配置都未被修改。

`npm run e2e -- claude-code-fixes` 验证 Shift+Enter 软换行后用 Enter 提交整段多行输入、真实鼠标选区和 macOS 系统复制，以及从 Coil 移除运行会话后原始 Claude 日志保持完整且刷新不恢复登记。复制断言通过 Electron 主进程的 `clipboard.readText()` 读取真实系统剪贴板，不再拦截 `navigator.clipboard`。用量统计由独立的 `usage-dashboard` 场景验证，终端和输入框不再显示会话累计用量按钮或弹窗。

`npm run e2e -- claude-code-clipboard` 是 macOS 真剪贴板回归：真实 PTY 输出 OSC 52 的 BEL / ST 结束符、跨数据块的 base64 与结束符、Unicode / 换行；同时验证 Cmd+C 与右键菜单复制，刷新重放不会再次覆盖剪贴板，OSC 52 查询不会读取系统剪贴板或把内容回传给 PTY。场景仅使用带唯一标记的合成文本，不使用真实 Claude 账号。

上述剪贴板测试开始前，通过 AppKit 在内存中保存 NSPasteboard 每个 item 的全部原生格式和字节，结束后一次恢复；如果任一格式无法完整保存，会在写入前中止。恢复操作检查当前仍为测试内容，并在原生层再次核对 changeCount；若期间用户复制了新内容，保留该内容。原剪贴板数据不会写入测试日志或截图。辅助的图片写入只使用合成图片，按原生字节与 changeCount 确认归属。所有场景启动仓库的开发构建和隔离数据目录，不打包、安装、替换或关闭用户已有的 Mac 应用。

`npm run e2e -- usage-dashboard` 验证侧栏独立用量统计页。初次打开、重开、等待、页面恢复可见及范围/筛选切换均不扫描或刷新原始日志，只有点击刷新才更新快照。本机范围汇总六类客户端历史，包括外部会话、归档和子代理；Coil 范围只显示软件产生的请求。场景覆盖趋势、热力图、分类环图、模型分布、日期/来源筛选、分页与远程页面，并通过真实 mock 模型请求验证独立账本与会话日志不重复计数，删除对话后统计仍保留。全部来源目录使用隔离夹具。

`npm run e2e -- claude-code-ssh` 通过隔离的 OpenSSH 夹具运行真实 Python supervisor、远端 PTY 和生命周期 hooks，不连接用户主机。覆盖本机没有 Claude CLI 时使用 SSH、配置别名和手动主机、显式检测、启动失败后保留弹窗重试、带空格和引号的远端目录、标题同步、切换保活与空闲释放、按原生 UUID 恢复，以及仅显示 Coil 登记会话。列表读取不会触发 SSH 连接。附件回归验证原生 Electron 文件和浏览器 File 拖入后，远端文件字节及终端路径输入正确；macOS 还使用真实纯图片剪贴板和 ⌘V，验证自动上传截图。插入路径不会自动发送，过期终端版本拒绝附件，测试按原生格式保存并恢复剪贴板。

`claude-code` 与 `claude-code-ssh` 还覆盖 compact 后从侧栏重新打开：正常同 UUID 压缩不新增登记，实际启动参数继续使用原 UUID 的 `--resume`；另用明确标记的容错夹具模拟认证 CLI 上报新 UUID，验证 Coil 原子迁移登记、保留标题和创建时间、原始日志不删除，并在刷新界面后仍恢复新的 UUID。换 UUID 是兼容性回归场景，不表示所有 Claude Code 版本的正常 compact 都会换 UUID。

两个场景还包含真实无 hook 续接：夹具仅在 A 日志写 `continued-in → B`，后续消息只写 B，hook 审计证明没有发送身份切换通知。立即关闭旧 UI 句柄、刷新页面、重新打开同一逻辑会话后，必须实际执行 `--resume B` 并读到 B 的最新内容；磁盘登记不能恢复成 A，旧原生日志继续保留。本机和 SSH 的纯 resolver 测试另覆盖多跳、缺失/空壳目标、歧义、循环、日志变化复核，以及原生显式 `/resume` 的时间边界。

`npm run e2e -- claude-code-rendering` 启用 GPU，验证宿主带有 `NO_COLOR` / `FORCE_COLOR=0` 时，原生 PTY 仍能检测真实颜色能力；通过截图像素检查 RGB、ANSI 警告色及连续方块字符没有横缝，同时缩放真实窗口，检查右下角的最后一个终端格没有被留白裁切。场景也从外观设置中切换浅色、暖纸、深色、深蓝及跟随界面，验证实际画布背景、设置持久化和原 CLI 进程保留。常规 `claude-code` 场景保留禁用 GPU 的环境，验证软件渲染时的会话生命周期和输入仍正常。

## 它怎么工作

- `mock-gateway.mjs`：实现 OpenAI Chat Completions 的流式接口，在 CoilCoil 里被配成
  一个普通的自定义模型「Mock 1」（默认模型，也是各个子 Agent profile 的模型）。
- `harness.mjs`：启动 App（临时数据目录、预配 mock 模型、挂载 projA / projB 两个
  文件夹、跳过引导页）、起一个本地测试网站（`site/`），以及模拟用户操作的辅助函数。
- `scenarios/*.mjs`：每个场景一个文件，导出 `description` 和 `run(ctx)`；用
  `check(说明, 是否通过, 细节)` 记录结果，`shot(名字)` 截图。
- `run.mjs`：按顺序跑场景、汇总结果。

## 剧本怎么写

发给 App 的消息里带一段 `MOCK:[...]`，模型就按它一步步回复。前面可以带一个标签，
它同时会成为会话标题，方便在侧栏里找：

```
会话一 MOCK:[{"tool":"browser","args":{"action":"call","tool":"open","args":{"url":"http://..."}}},{"echo":true}]
```

每一步是其中之一：

| 步骤 | 模型这一轮做什么 |
|---|---|
| `{"tool": "名字", "args": {...}}` | 调一次工具（`purpose` 字段自动补上） |
| `{"tools": [{...}, {...}]}` | 同一轮里调好几个工具 |
| `{"text": "..."}` | 回一段文字 |
| `{"echo": true}` | 回一段「工具返回：……」，原样引用上一个工具的结果，方便在界面上核对 |

聊天里看到的「工具返回：……」就是 `echo` 这一步，是测试手段，真实模型不会这样回复。

子 Agent 的剧本写在派发它时的 `task` 里，同样用 `MOCK:[...]`。网关把收到的每个请求
（带了哪些工具、最后一条消息、这一轮的回复、完整的系统提示词）记在日志里，场景里用
`gatewayLog()` 读，可以检查某个 Agent 当时手里到底有哪些工具、模型真正收到了什么
系统提示词（`system-prompt` 场景就是这么检查的）。
