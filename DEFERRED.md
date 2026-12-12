# DEFERRED.md -- items this project is knowingly NOT doing yet.

Purpose: keep the instrument run honest. An item listed here is reported as **SKIP with a reason**, not as a
pass (which would be a fake green) and not as a permanent failure (which trains the reader to ignore red).
Every entry must say WHO decided, WHEN, and WHAT would unblock it.

Tag format: `[tag]` -- the tag is matched literally by tools/shell-tests.mjs.

---

## [frontend-dist] 官方前端（chat-demo）的预构建产物尚未放入 assets/web

- **决定人 / 时间**：用户 2026-12-06（原话选择："先放着，去做 P3"）。
- **现象**：在 PC 上装 chat-demo 的构建依赖反复卡死。已排除的：网络（直连与走代理都能 1–2 秒拿到 302）、
  代理变量（HTTP(S)_PROXY 指向 127.0.0.1:52883，NO_PROXY 正常）、磁盘（C:/D: 均为本机 NTFS 固定盘、空间充足）、
  残留进程占锁（全机 8 个 node 进程逐个查过命令行，没有一个属于本项目）。
- **已试**：pnpm 默认链接器（官方源，20 分钟无进展）· pnpm + CN 镜像 + 热 store（`resolved 218, reused 216,
  downloaded 0, added 0`，卡在链接阶段）· pnpm `--node-linker=hoisted`（同样卡）· pnpm `--package-import-method=copy
  --ignore-scripts`（卡在 `added 233/237`）· npm + CN 镜像（15 分钟，npm 缓存 12 秒零增长 ⇒ 并未在下载）·
  pnpm `--offline`（2 秒快速失败，报 `ERR_PNPM_NO_OFFLINE_TARBALL`：有包不在 store 里）·
  pnpm `--fetch-timeout=20000 --fetch-retries=0`（仍然超过 600 秒 ⇒ 不是慢，是连接/等待层被吊住）。
- **共同特征**：两种包管理器都在"差最后几个包"处 **0 CPU 等待**（进程存活、CPU 9.1 秒 / 9 分钟）。
- **不阻塞什么**：壳本身已能在真机上启动内置 Node 并出 WebGUI（P2 门禁已闭合，有截图与日志）。
  P3 六项功能与官方前端**无依赖关系**，因此按用户决定先做 P3。
- **解封条件**：任一条即可 —— ① 用户告知本机环境特征（杀软/虚拟盘等）后据此再诊断；
  ② 用户直接提供一份 build 好的 `dist/`（放进 `vendor/chat-demo/chat-demo-main/dist` 后跑
  `tools/build-frontend.ps1` 的拷贝段，或直接拷进 `shell/app/src/main/assets/web`）；
  ③ 换一台机器/环境构建一次。
- **当前状态**：`shell/app/src/main/assets/serve-web.mjs` 已就位，`/` 会先找 `files/usr/web/index.html`，
  找不到时该路由返回 404（`/acceptance` 诊断页始终可用）。

### 追加：2026-12-06 傍晚的绕过尝试（用户指示"试试绕过，不可行就放弃"）—— **已放弃**

按用户的授权做了限时尝试，结果是**放弃**。追加两条**新的实测**，它们把可能性范围缩小了：

1. **文件创建本身是正常的**（这条否掉了"磁盘/杀软慢"这个最像的假设）：
   1000 个 1 KB 小文件 —— node_modules 目录 503 ms（1990 文件/秒）· logs 390 ms · `%TEMP%` 396 ms ·
   `C:\...\Temp` 369 ms（2707 文件/秒）；40 个 1 MB 大文件 —— 37–56 ms（710–1086 MB/s）。
   各目录**同一量级**（最大差 1.36 倍，不是数量级差别）。脚本：`logs\_iobench.ps1`（纯 ASCII）。
   ⇒ 结论：卡点**在包管理器自己的逻辑里**，不在磁盘。
2. **`pnpm fetch` 停在同一相**：日志出现 `Importing packages to virtual store` /
   `Progress: resolved 235, reused 232, downloaded 0, added 232`（差 3 个），进程 CPU 6.1 秒、内存在涨、
   **下载数是 0** ⇒ 它确实不是在下载，而是在"导入虚拟存储"这一相等待。
   ⇒ 这说明：`pnpm install` 与 `pnpm fetch` 卡的是**同一处**，与项目代码无关。

3. **bun 这条路被下载挡住**：`bun` 是另一套完全独立的实现，本来是区分"项目/环境问题"与"这两个工具问题"的
   最便宜手段。但 —— npmmirror 的 bun 二进制路径 **404**；GitHub release 300 秒只传输了
   2,730,581 / 54,437,990 字节（≈ **9 KB/s**）；TUNA 的 github-release **没有镜像 bun**（404）。
   ⇒ 这条环境事实值得单独记住：**本机从 GitHub 拉 release 资产极慢到不可用**（同一天 PortableGit 的
   0 MB 失败是同一个原因），因此"从 GitHub 下东西"在本机不是可靠选项。

**放弃的理由与边界**：三套包管理器路径 + 七种配置 + 一次 I/O 基准之后，剩下的可能性都在
包管理器内部（等待某种在 0 CPU 下不超时的条件），继续追下去要动系统级设置，代价与收益已不匹配；
用户已预先授权在此情形下放弃。**不再投入时间**，P3 继续推进。若日后要重开，从这三点开始：
① 用 `--reporter=append-only` 复现并停在"导入虚拟存储"那一相；② 试在**另一台机器**上做同样的安装以隔离环境；
③ 若必须在本机，考虑先把 `node_modules` 建在另一台机器上再整体拷回。

---

## [embed-dsh-host] 内嵌 DSH 本体（host）**按原样**在安卓上起不来 —— **已走垫片解掉** ✓

- **决定人 / 时间**：用户 2026-12-06（当时方向待定）；**2026-12-07 已落地**（形态仍待用户点头）。
- **已经成立的**：host `@deepseek-ai/dsh 0.2.2-rc.5` **能在普通 node 下跑**（`--help`/`--version` 正常，exit 0）；
  依赖闭包 535 包 / 187.3 MB；`--profile desktop` 是 Electron 专属 ⇒ 改用 `--from-default-profile web`
  建自己的 profile **成功**。
- **原判断（仍然成立，只对"按原样"而言）**：启动死在 `dsh: host preparation failed: No usable native binding found for
  node-addon-require-builtin-<platform>`；该原生扩展**发布的平台清单里没有 android**
  （darwin-arm64/darwin-x64/linux-arm64-gnu/linux-arm64-musl/linux-x64-gnu/linux-x64-musl/win32-*-msvc），
  npm 上 `node-addon-require-builtin-android-arm64` 为 404。它在**启动路径**上（被 `@deepseek-ai/cordis-plugin-loader` 强制 require）。
- **★ 已采用的解（不增体积）**：把**本工程内那份** `node-addon-require-builtin` 换成 JS 垫片
  （`requireBuiltin(id) ⇒ require(id)`），并以 `--expose-internals` 启动 host。
  依据：该扩展三处使用面只做一件事（取 Node 内部模块），而 `node --expose-internals` 时这三个内部模块 3/3 可达。
  **代价**：`--expose-internals` 把内部模块暴露给同进程代码（对本应用可接受，已写进 `EMBED-README.md`）。
- **实测证据（2026-12-06 真机）**：手机上 host 已起来并打出 `dsh web: http://127.0.0.1:<port>/?token=…`；
  出厂六个 `@local/*` bundle 各有激活行，且无 `did not activate`。
- **仍待用户**：对"内嵌 DSH ＋ 一处平台垫片"这一**形态**点头 ✓；若该形态被否定，则本项按原样保持"未完成" ✓。
- **不阻塞什么**：壳、六项模块、两档权限（含 Shizuku 档 uid=2000 证据）都已跑通；面板在无前端时优雅降级。

### 追加：2026-12-06 21:1x —— **有解了** ✓（形态需用户确认）

原判断"安卓上起不来"仍然成立 ✓（**按原样**），但存在一条**不增体积**的本地垫片路 ✓：
1. 手机上要的落点是 `node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node`
   （来自 `runtimeSuffix()` 的末枝 ✓；NAPI v9 是稳定 ABI ✓）；
2. 该扩展的三处使用面**只做一件事**：取 Node 内部模块
   （`internal/modules/esm/loader` / `cjs/loader` / `helpers`）；其中 `dsh-app-boot` 在**模块加载时无条件 require** 它 ✗；
3. **实测**：`node --expose-internals` 时这三个内部模块 **3/3 可达** ✓（不带 flag 时 0/3 ✗）；
4. ⇒ 把**本工程内那份** `node-addon-require-builtin` 换成 JS 垫片（`requireBuiltin(id) ⇒ require(id)`），
   并以 `--expose-internals` 启动 host ⇒ 即可绕开原生绑定 ✓。
   **代价**：形态是"内嵌 DSH + 一处平台垫片"；`--expose-internals` 把内部模块暴露给同进程代码（对本应用可接受，需写进说明）。
   **若该垫片方案被否定**，则本项按原样保持"未完成" ✓。
