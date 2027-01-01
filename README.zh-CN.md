<p align="center">
  <img src="packages/web/public/kulo-icon.png" width="84" alt="Kulo">
</p>

<h1 align="center">Kulo</h1>

<p align="center"><strong>开源、自托管的个人 Super Agent</strong></p>

<p align="center">
  <a href="README.md">English</a> | 简体中文
</p>

<p align="center">
  <a href="https://kulo.dev/"><img src="https://img.shields.io/badge/%E5%AE%98%E7%BD%91-kulo.dev-FF6B35?labelColor=111111" alt="官网 kulo.dev"></a>
  <a href="https://github.com/moonoops/Kulo/releases"><img src="https://img.shields.io/github/v/release/moonoops/Kulo?color=FF6B35&labelColor=111111" alt="最新发布"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0%20%7C%20Edge%20Apache--2.0-111111?labelColor=292929" alt="开源协议"></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows%20%7C%20iOS%20%7C%20watchOS%20%7C%20Android-111111?labelColor=292929" alt="支持平台">
  <img src="https://img.shields.io/badge/node-%E2%89%A522.24-059669?labelColor=111111" alt="Node.js >= 22.24">
</p>

<p align="center">
  <a href="https://kulo.dev/"><strong>在线体验与官网 (kulo.dev)</strong></a> ·
  <a href="https://kulo.dev/downloads/">下载中心</a> ·
  <a href="https://kulo.dev/testflight/">TestFlight</a> ·
  <a href="https://kulo.dev/docs/quick-start/">说明文档</a>
</p>

<p align="center">
  <a href="#workspace">多端界面</a> ·
  <a href="#architecture">系统架构</a> ·
  <a href="#collaboration">协作与记忆</a> ·
  <a href="#capabilities">核心能力</a> ·
  <a href="#quick-start">快速开始</a> ·
  <a href="#packages">仓库与评测</a>
</p>

<p align="center">
  <a href="https://kulo.dev/">
    <img src="assets/readme/hero-banner-zh.webp" alt="Kulo — 开源、自托管的个人 Super Agent">
  </a>
  <br>
  <sub><em>前往官网 <a href="https://kulo.dev/">kulo.dev</a> 直接交互体验 PC/Mac、手机与 Apple Watch 工作台。</em></sub>
</p>

---

**Kulo** 是运行在你自有设备上的个人多智能体工作区。你可以直接与任意 Agent 私聊，也可以在群聊中用 `@` 点名多个成员协作，或由 Kulo 跨电脑、手机与外部工具拆分任务并核验交付，在所有终端之间同步对话、记忆与任务进度。

| 核心支柱 | 能力概览 |
| :--- | :--- |
| **多 Agent 协作** | 统筹内部 Agent、外部 ACP 客户端与 Personal Agents 并行执行，记忆分层隔离并支持本地加密。 |
| **多模态工作台** | 私聊与群聊支持原声语音、实时音视频与屏幕共享通话、生成式 UI 及文档内联预览。 |
| **自托管设备网络** | 一主多备 Hub、多路径选路（局域网 / IPv4·IPv6 / 自建 VPS 中继 / Tailscale / 官方 P2P·TURN）与脱敏离线推送。 |
| **模型与订阅组合** | 通过 API、内置 OAuth（Pi）或本机 CLI 接入，按模型分层自由组合 Antigravity、Codex、Claude Code 等订阅。 |

---

<a id="workspace"></a>
## 多端实机界面（Mac · iOS · Apple Watch）

<p align="center">
  <a href="https://kulo.dev/#interaction">
    <img src="assets/readme/ui-mac-zh.webp" alt="Kulo PC 与 Mac 桌面端工作台界面：多 Agent 侧栏、话题清单、内联 HTML 预览与语音消息">
  </a>
</p>

<p align="center">
  <a href="https://kulo.dev/#interaction">
    <img src="assets/readme/ui-mobile-watch-zh.webp" alt="Kulo iPhone iOS 与独立 Apple Watch watchOS 界面展示">
  </a>
  <br>
  <sub><em>同一段对话在 PC/Mac、iPhone/iPad、Android 与独立 Apple Watch 间实时同步 —— <a href="https://kulo.dev/#interaction">前往 kulo.dev 在线点击体验三端交互工作台</a>。</em></sub>
</p>

---

<a id="architecture"></a>
## 系统架构与设备组网

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/kulo-architecture-zh-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/kulo-architecture-zh-light.svg">
    <img src="assets/readme/kulo-architecture-zh-light.svg" alt="Kulo 自托管设备网络与边缘服务架构">
  </picture>
</p>

- **中控与执行分离**：主 Hub（`@kulo/hub`，基于 `Pi Durable`）集中管理对话、任务、全量记忆与密钥库；执行环境（`@kulo/env`，基于 `Pi Env`）就近运行在文件所在的设备上——既可与 Hub 同机运行，也可通过本机 `~/.ssh/config` 一键 SSH 部署或 `kulo join` 接入其他 macOS / Linux / Windows 主机，或由 Android 端在细粒度权限组下作为受控执行环境运行。
- **一主多备（确认接管）**：可配对多台常驻电脑作为热备 Hub，通过 IPv4 / IPv6 实时增量同步数据；主机离线后先检查备机同步状态，确认切换后再由备机接管，外部项目文件夹始终保留在各自执行设备上。
- **多路径连接与自建 VPS 中继**：自动按 **局域网直连 → 公网直连（IPv4/IPv6）→ 自建 VPS 中继 → Tailscale / DERP → 可选官方 P2P / TURN** 择优建连；配对自己的公网 VPS 后，可分别开关公网设备中继与音视频通话中继。
- **可选、零正文的边缘服务（`Apache-2.0`）**：`kulo.dev` 官方服务默认关闭，且三个独立子包均可完全自建于 Cloudflare Workers、Node.js 22 或 Docker：
  - [`@kulo/p2p-signal`](packages/p2p-signal/README.md) 仅协助 ICE 建连与有界 TURN 兜底，不存储正文内容。
  - [`@kulo/push-relay`](packages/push-relay/README.md) 通过端到端加密盲转发 Apple 离线提醒，支持三档锁屏预览控制（**仅通知** / **仅标题** / **标题和摘要**，敏感事件自动退回通用通知）；Android 通过前台常驻服务在本机生成通知，同时支持 Bark / ntfy / Webhook / Telegram。
  - [`@kulo/bridge-relay`](packages/bridge-relay/README.md) 提供零落盘 HTTPS-to-WebSocket 反向隧道，无需公网 IP 即可双向连接云端 Personal Agents。

> 更多细节见官网文档：[多设备接入与移动端](https://kulo.dev/docs/devices-and-mobile/) · [官方服务与隐私模型](https://kulo.dev/docs/official-services-privacy/)

---

<a id="collaboration"></a>
## 三层模型、多 Agent 协作与分层记忆

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/kulo-collaboration-zh-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/kulo-collaboration-zh-light.svg">
    <img src="assets/readme/kulo-collaboration-zh-light.svg" alt="Kulo 三层模型、多 Agent 协作、Evolver 与 RawRAG 分层记忆">
  </picture>
</p>

- **Kulo 三层模型架构**：在同一个 Kulo Super Agent 内分别配置**主模型**（理解意图、任务拆分、验收与交付）、**潜意识模型**（后台整理记忆、分拣通知与协调群聊，不直接调用执行工具）与 **Live 模型**（全双工实时语音、摄像头画面与共享屏幕理解）。
- **内部 Agent、外部 ACP 与 Personal Agents**：既可直接与单个成员私聊，也可在群聊中用 `@` 点名并行协作。支持接入 **Antigravity（`agy`）**、**Claude Code**、**Codex**、**OpenCode**、**Gemini CLI**、**DeepSeek Harness（DSH）**、**Hermes**、**OpenClaw** 及自定义 ACP 客户端复用已有订阅，也可独立授权 **Meta Muse**、**GPT Dots**、**Grok Bot** 等 Personal Agents。任务进行中随时可插话纠偏，或使用 `/btw` 展开侧边支线追问。
- **Evolver 与 Orchestrator**：**Orchestrator** 在后台管理长期计划、定时检查与外部事件订阅，不打扰群聊；**Evolver** 作为独立观测助手回顾你授权的工作记录，定位反复出现的问题，仅在获得你的批准后开展隔离实验，查看结果后再由你决定是否启用或回滚。
- **全量记忆留存与四层权限（`RawRAG + SQLCipher`）**：Hub 将完整对话原文与摘要分开保存，更换模型或运行框架（Harness）后历史记录仍在。**RawRAG** 按轮次保留日期与发言人，结合关键词与语义检索（支持本地 `llama.cpp` 向量与重排模型，更换向量模型后可从原文重建索引）。权限按**用户画像**、**话题记忆**、**任务记忆**与**Agent 私人笔记**（委派时不转交其他成员）四层隔离；支持开启本地 SQLCipher 数据库加密，并导出加密备份与独立恢复密钥跨设备迁移。

> 更多细节见官网文档：[多 Agent 协作与记忆](https://kulo.dev/docs/agents-and-memory/)

---

<a id="capabilities"></a>
## 日常体验与安全能力

| 能力模块 | 说明 |
| :--- | :--- |
| **音视频多模态交互** | Live 全双工语音通话，兼容模型支持视频通话与屏幕共享（预览版）；支持音频输入的模型默认**原声直传**语音消息，保留语调、重音与停顿；ASR（含本地 Sherpa-ONNX）与 TTS 可独立配置。 |
| **生成式 UI 与文档直看** | 内置 20 种生成式 UI 组件与内联矢量图，对话内直接预览 HTML、PDF、`.docx`、多表 `.xlsx` 与 `.pptx`，弹窗底部支持原位追问。 |
| **电脑操控与一键接管** | 按设备分别授权浏览器与桌面自动化，对话中实时观看画面，遇到登录或验证码时单击即可人工接管，完成后交回继续执行。 |
| **智能免打扰与消息分拣** | 在对话或设置中指定免打扰时段（**智能模式**按紧急度放行，或选择**绝不打扰**）；按 Agent 授权接入 macOS 通知、短信、邮件、飞书、Spark Mail、GitHub、Home Assistant、Apple Health 与标准 MCP 工具。 |
| **免费搜索与图像生成** | 内置免费 Exa 联网搜索（无需 API 密钥，结果可追溯至原文），支持在对话内生成图片及基于参考图编辑构图。 |
| **系统沙箱、更新与恢复** | 支持 macOS Seatbelt、Linux Bubblewrap、Windows 受限隔离与暂存副本（合入前审阅 Diff）；高危操作明确二次确认；内置签名自动更新（`kulo update`）与独立故障回滚工具 `kulo-rescue`。 |

---

<a id="quick-start"></a>
## 快速开始

### 1. 下载安装包（桌面端、服务端与移动端）

前往 [kulo.dev/downloads](https://kulo.dev/downloads/) 或 [GitHub Releases](https://github.com/moonoops/Kulo/releases/latest) 获取官方构建：

- **macOS 14+ (Apple Silicon)**：下载 `Kulo-0.3.0-darwin-arm64.dmg` 并将 `Kulo.app` 拖入 `/Applications`（「应用程序」）。官方包已使用 Developer ID Application 证书（Hardened Runtime）签名并经 Apple 公证与装订，双击即可直接打开。可直接以单机模式运行（内置主 Hub 与本机执行环境），也可切换为**附着模式**直连 Mac mini 或 Linux 服务器上常驻的 `kulo host`，无需重复启动本地 Hub。
- **Windows 10/11 (x64，预览版)**：下载 `Kulo-Setup-0.3.0-win32-x64.exe`（当前用户级 NSIS 安装包），运行安装向导即可完成安装。
- **Linux (x64 / arm64)**：
  - **桌面 `.deb` 安装包**（Debian / Ubuntu）：执行 `sudo apt install ./Kulo-0.3.0-linux-amd64.deb`（或 `Kulo-0.3.0-linux-arm64.deb`），同时安装桌面客户端与 `/usr/bin/kulo` 命令行入口。
  - **服务器无头运行时**：解压 `Kulo-Runtime-0.3.0-linux-x64.tar.gz`（或 `arm64.tar.gz`）后运行 `./Kulo-Runtime-0.3.0-linux-x64/bin/kulo-host`。
- **Android 11+ (`arm64-v8a`)**：前往 [GitHub Releases](https://github.com/moonoops/Kulo/releases/latest) 或 [kulo.dev/downloads](https://kulo.dev/downloads/) 下载 `Kulo-Android-0.3.0-release-arm64.apk`，既可作为随身客户端，也可按细粒度权限组开启受控执行环境。
- **iPhone / iPad / Apple Watch (iOS 17+ / iPadOS / watchOS 10+)**：前往 [kulo.dev/testflight](https://kulo.dev/testflight/) 加入 TestFlight 公测。

### 2. 从源码构建运行

需要 **Node.js ≥ 22.24.0** 与 **pnpm 12.31.0**：

```sh
git clone https://github.com/moonoops/Kulo.git
cd Kulo
pnpm install
cp .env.example .env
# 在 .env 中设置随机 KULO_AUTH_TOKEN（建议 32 位以上）
pnpm build
node packages/cli/dist/bin.js open
```

执行 `open` 后会启动主 Hub 与本机执行环境，并自动打开 `http://localhost:7788`，模型订阅、外部 ACP 客户端与连接器均可在设置页直接配置。

### 3. 多设备组网、更新与故障恢复

```sh
# 将其他 macOS / Linux / Windows 主机接入主 Hub（亦可在设置页自动读取 ~/.ssh/config 一键 SSH 部署）
node packages/cli/dist/bin.js join --hub <host-address> --invite <invitation>

# 在 Mac mini 或 Linux 服务器上以无头后台服务常驻运行 Hub
node packages/cli/dist/bin.js host

# 检查并应用签名更新（或使用独立工具 kulo-rescue 进行版本诊断与回滚）
node packages/cli/dist/bin.js update --check
kulo-rescue inspect --data-dir <path>

# 为源码运行的节点按需安装浏览器自动化运行依赖（可选）
pnpm --filter @kulo/env exec agent-browser install
```

<details>
<summary><strong>CLI 命令参考与平台支持</strong></summary>

<br>

#### 常用 CLI 命令

| 命令 | 用途 |
| :--- | :--- |
| `node packages/cli/dist/bin.js open [--no-open]` | 启动 Hub 与本机执行环境，并打开网页工作台 |
| `node packages/cli/dist/bin.js host [--data-dir <dir>] [--key-file <file>]` | 以无界面后台服务模式长期运行 Hub |
| `node packages/cli/dist/bin.js dev [--port 7788] [--no-tui] [--standalone]` | 连接已有 Hub 或启动本地开发实例与终端界面 |
| `node packages/cli/dist/bin.js join --hub <url> --invite <token>` | 将当前电脑配对为远端执行环境 |
| `node packages/cli/dist/bin.js hub [--host 0.0.0.0] [--port 7788] [--no-local-env]` | 单独启动 Hub 中控服务 |
| `node packages/cli/dist/bin.js env --connect <ws-url> --id <env-id> --token <token>` | 单独启动执行环境 |
| `node packages/cli/dist/bin.js chat` | 打开终端交互界面（TUI） |
| `node packages/cli/dist/bin.js update [--check] [--yes]` | 检查并应用经过签名校验的 Kulo 更新 |
| `kulo-rescue <inspect\|versions\|rollback\|export\|gc\|safe-mode\|cleanup> --data-dir <path>` | 独立版本诊断、签名校验与故障回滚工具 |

#### 平台支持

| 组件 | 当前范围 |
| :--- | :--- |
| **桌面端** | macOS 14+（`arm64` `.dmg`，已签名并公证）、Windows 10/11（`x64` NSIS，预览版）、Linux（`x64`/`arm64` `.deb` 与无头 `.tar.gz`） |
| **网页与终端** | 现代桌面及移动端浏览器；跨平台命令行 TUI |
| **手机与手表端** | iOS 17+、iPadOS、独立 watchOS 10+、Android 11+（随身客户端 + 受控执行环境） |
| **执行隔离** | Node.js ≥ 22.24（macOS Seatbelt、Linux Bubblewrap、Windows 受限隔离与暂存副本） |

完整参考见官网 [CLI 命令与故障恢复](https://kulo.dev/docs/cli-and-recovery/)。

</details>

---

<a id="packages"></a>
## 仓库结构、开发校验与本地评测

| 目录 | 许可 | 职责 |
| :--- | :---: | :--- |
| [`packages/hub`](packages/hub) | AGPL-3.0 | 中控服务：主脑/潜意识调度、SQLite + RawRAG 记忆、SQLCipher 加密、密钥库与连接器 |
| [`packages/env`](packages/env) | AGPL-3.0 | 执行环境：反向连接、OS 沙箱、暂存副本、浏览器/桌面操控与外部 ACP 驱动 |
| [`packages/web`](packages/web) | AGPL-3.0 | Web 工作台：React 19 + Vite + Tailwind CSS v4 + HeroUI v3、生成式 UI 与文档预览 |
| [`packages/desktop`](packages/desktop) | AGPL-3.0 | 跨平台桌面壳、托盘、系统通知、附着模式、签名自动更新与打包脚本 |
| [`packages/cli`](packages/cli) | AGPL-3.0 | 命令行入口（`open` / `host` / `join` / `dev` / `update`）与终端交互界面 |
| [`packages/protocol`](packages/protocol) | AGPL-3.0 | 共享领域类型、校验规则、Android 能力目录与跨端通信契约 |
| [`packages/recovery`](packages/recovery) | AGPL-3.0 | 发布清单签名校验、自动回滚与独立恢复工具 `kulo-rescue` |
| [`packages/edge-core`](packages/edge-core) | Apache-2.0 | 边缘服务共享基础库（设备硬件校验、密封令牌与限流） |
| [`packages/p2p-signal`](packages/p2p-signal/README.md) | Apache-2.0 | P2P ICE 穿透建连与有界 TURN 服务（Cloudflare Workers / Node.js 22） |
| [`packages/push-relay`](packages/push-relay/README.md) | Apache-2.0 | 端到端加密盲转发 APNs 推送中继（Cloudflare Workers / Node.js 22 / Docker） |
| [`packages/bridge-relay`](packages/bridge-relay/README.md) | Apache-2.0 | 零落盘 HTTPS-to-WebSocket 反向隧道，用于 Personal Agents（Cloudflare Workers / Node.js 22 / Docker） |

### 开发验证与本地回放评测

提交 Pull Request 前请运行完整类型检查、全仓构建与测试套件（macOS 建议使用与 CI 一致的 Node.js `22.24.0` 官方独立发行版，隔离与恢复测试会将 Node 复制到临时目录）：

```sh
pnpm typecheck && pnpm build && pnpm test
```

如需离线确定性核对 Hub 调度身份、委派交接、成果交付与候选回归，请参考 [`scripts/eval/README.md`](scripts/eval/README.md) 运行本地回放评测（`pnpm eval:local`）。

更多指南：[贡献指南 (CONTRIBUTING)](CONTRIBUTING.md) · [安全策略 (SECURITY)](SECURITY.md) · [更新日志 (CHANGELOG)](CHANGELOG.md)

---

<p align="center">
  <a href="https://kulo.dev/">
    <img src="assets/readme/closing-banner-zh.webp" alt="总有一天，一句「老样子」就够了">
  </a>
</p>

## 致谢与开源许可

衷心感谢开源社区的每一位朋友、贡献者、早期测试者，特别感谢 **[LINUX DO](https://linux.do/)** 社区一直以来的交流、实测反馈与大力支持。

Kulo 同样得益于众多优秀的开源项目：[Pi](https://github.com/earendil-works/pi)、Vercel Labs（[json-render](https://github.com/vercel-labs/json-render) / [skills](https://github.com/vercel-labs/skills) / [agent-browser](https://github.com/vercel-labs/agent-browser) / [agent-desktop](https://github.com/vercel-labs/agent-desktop)）、[HeroUI](https://github.com/heroui-inc/heroui)、[llama.cpp](https://github.com/ggml-org/llama.cpp)、[Sherpa-ONNX](https://github.com/k2-fsa/sherpa-onnx)，以及 [acp-kernel](https://github.com/ranxianglei/acp-kernel) 与 [Billion Context](https://github.com/ranxianglei/billion-context)。第三方依赖与保留许可声明详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

核心仓库原创代码采用 **GNU Affero General Public License v3.0 only ([LICENSE](LICENSE))**；四个独立边缘服务子包（`packages/edge-core`、`packages/p2p-signal`、`packages/push-relay`、`packages/bridge-relay`）独立采用 **Apache-2.0** 许可。
