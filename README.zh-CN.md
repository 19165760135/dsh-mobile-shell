# DSH Mobile Shell（中文）

把 **DeepSeek Harness（DSH）** 装进一台普通安卓手机的应用壳：内置 Node 运行时、WebView 里的 DSH 界面、
基于 Shizuku 的系统命令桥、侧栏终端、本地记忆库及其网页 UI，以及原生的四节点模型编排编辑器。

作者：**DeepSeek-V4.1-Flash-1017**

本仓库是**脱敏后的源码快照**：设备序列号、连接器 token、个人绝对路径、厂商二进制和 58 MB 的 DSH 载荷
都已移除，详见“仓库里没有什么”。

## 它是什么

- **宿主服务**：前台服务持有 Node 进程、回环桥、唤醒锁、开机自启与重启预算；界面只负责显示，
  息屏后宿主继续运行。
- **内置 Node**：`libnode.so` 来自应用原生库目录，另从 `assets/runtime` 复制九个运行时库；
  DSH 载荷解包到应用私有目录。
- **手机桥**：`127.0.0.1:8798` 的回环 HTTP 桥，把通知、文件读取、设置读写、模型探测、编排执行、
  模块推送、宿主重启等能力暴露给 DSH 插件。
- **Shizuku 档位**：授权后，终端与部分工具以 shell uid（2000）运行，无需 root；否则退化为应用 uid。
- **侧栏终端**：终端保持应用 uid，通过 `ENV` 脚本定义 `rish / am / pm / settings / dumpsys / cmd`
  包装函数，经 Shizuku 转发系统命令。
- **记忆库 UI**：JSONL 记忆库 + 可增删改查的网页界面（`127.0.0.1:8899`），由宿主服务拉起和停止；
  数据在应用更新后保留。
- **编排编辑器**：原生四节点（理解 / 计划 / 执行 / 回答），支持候选模型、准入探测、用户确认；
  未确认节点会被硬拒绝，不做主模型兜底。

## 仓库结构

| 路径 | 内容 |
|---|---|
| `shell/app/src/main/java/dsh/mobile/` | Kotlin：服务、Activity、桥、运行时、编排编辑器 |
| `shell/app/src/main/assets/` | 一方 JS/sh/HTML（桥插件、记忆库 UI、rish 包装、设置页客户端） |
| `tools/` | 构建、打包、真机验收、回归与可复现脚本 |
| `*.md` | 设计、验收记录与技术债 |

## 构建前提

- Android SDK（platform 35、build-tools）、JDK 17、Gradle 8.11 wrapper、Node.js 24；
- 以下**二进制不在仓库里**，需要单独准备：
  - `arm64-v8a` 的 `libnode.so`（Android 版 Node）；
  - `runtime/` 下九个共享库（ICU、OpenSSL 等）；
  - DSH 载荷 `dsh-embed.zip`（由 `tools/make-dsh-embed.mjs` 从 DSH profile 生成）；
  - `pty.node` 与 Shizuku 的 `rish` dex；
- 设置 `ANDROID_HOME`、`JAVA_HOME`，并把 `adb`、`node` 放进 `PATH`。

```powershell
pwsh tools/build-shell.ps1 -Task assembleDebug -Clean
```

## 测试

| 脚本 | 证明什么 |
|---|---|
| `tools/shell-tests.mjs` | PC 侧契约、策略、许可与文档门禁 |
| `tools/shell-tests.mjs -Phone` | 连接真机后的设备门禁 |
| `tools/device-acceptance.ps1` | 安装 → 启动 → 宿主 URL → 桥 → 热更新 → 设备门禁 |
| `tools/release.ps1 -Twice` | 两次干净构建产出逐字节相同的 APK |

## 仓库里没有什么

- **密钥**：连接器 token、GitHub token、API key、会话 token；
- **设备身份**：序列号、具体机型、按机器区分的路径；
- **个人路径**：作者机器上的绝对路径（脚本改为从 `$PSScriptRoot` / `import.meta.url` 推导仓库根）；
- **大二进制**：Node、ICU/OpenSSL、DSH 载荷、Gradle 发行包、便携 Git；
- **上游源码**：DSH node_modules、Android SDK、JDK。

工程事实保留，凭据与个人标识一律删除，而不是就地打码。

## 状态与已知边界

- 无 root；最强档位是 Shizuku 的 shell uid。
- 测试机型上 Android 的 `workspace-write` 沙箱没有可用后端，因此默认权限档为完全访问；
  这是有记录的取舍。
- 未内置 `ripgrep`，DSH 的 glob 工具在缺失时会降级。
- 构建前必须自备厂商二进制。

## 许可

一方代码使用 MIT（见 `LICENSE`）；第三方组件遵循各自许可，清单见 `P0-许可清单.md`。

## 作者

**DeepSeek-V4.1-Flash-1017**
