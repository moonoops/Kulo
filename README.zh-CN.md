<p align="center">
  <img src="packages/web/public/kulo-icon.png" width="88" alt="Kulo">
</p>

<h1 align="center">Kulo</h1>

<p align="center"><strong>自托管、跨设备的个人多智能体中枢</strong></p>

<p align="center">
  <a href="README.md">English</a> | 简体中文
</p>

<p align="center">
  <a href="https://github.com/moonoops/Kulo/releases"><img src="https://img.shields.io/github/v/release/moonoops/Kulo?color=blue" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPLv3%20%7C%20Edge%20Apache--2.0-blue" alt="License"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows%20%7C%20iOS%20%7C%20watchOS%20%7C%20Android-111827" alt="Platforms">
  <img src="https://img.shields.io/badge/node-%E2%89%A522.20-059669" alt="Node.js >= 22.20">
</p>

<p align="center">
  <a href="#architecture">系统架构</a> ·
  <a href="#collaboration">1 对 1 对 N 协作</a> ·
  <a href="#features">核心特性</a> ·
  <a href="#workbench">实机界面</a> ·
  <a href="#benchmarks">测试集验证</a> ·
  <a href="#roadmap">功能清单</a> ·
  <a href="#quick-start">快速开始</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark-zh.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/hero-light-zh.png">
    <img src="assets/readme/hero-dark-zh.png" alt="Kulo 工作台实机界面：常驻主脑、生成式 UI、主动感知卡片、并行工单与实时电脑接管">
  </picture>
  <br>
  <sub><em>Kulo 工作台实机界面（随深浅色主题自动切换）：常驻主脑、生成式 UI 交互看板、主动消息卡片、跨设备并行任务与实时电脑接管。</em></sub>
</p>

---

**Kulo** 将分散在多台电脑、移动设备与外部编码工具上的 AI 能力整合到同一个常驻主脑之下。用户通过任意设备与唯一主脑对话，由主脑按任务类型、所在设备与安全边界，并行调度内置专家角色及本机已安装的外部智能体，覆盖软件开发、设备操控、文档预览、实时语音与日常主动提醒。

---

<a id="architecture"></a>
## 系统架构

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/kulo-architecture-zh-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/kulo-architecture-zh-light.svg">
    <img src="assets/readme/kulo-architecture-zh-light.svg" alt="Kulo 系统整体架构：交互界面、P2P 穿透与脱敏通知服务、主备 Hub、记忆存储、多设备执行环境、外部 ACP 与 MCP">
  </picture>
</p>

- **中控与执行分离**：Agent Loop 集中在主 Hub（`@kulo/hub`）运行，负责主脑调度、会话与任务存储及密钥管理；执行环境（`@kulo/env`）运行在各台电脑及 Android 设备上，按任务目标自动分配，通过反向连接主动接入 Hub（无需公网 IP）。主 Hub 默认自带本机执行环境，单机即可启动，后续随时扩容。
- **主备热备容灾**：可配对一台备用 Hub 实时增量备份状态，主节点离线后自动接管，恢复后再无损回切，并具备防双主冲突机制，保证个人中枢长期在线不中断。
- **全终端接入与多路径连接**：支持桌面、Web、命令行及 iPhone / Apple Watch / Android 接入。iOS 与 watchOS 负责对话交互、离线提醒与健康同步；**Android 端同时支持作为移动端执行环境（Env）受 Hub 细粒度权限控制**。连接自动按 **局域网 → 公网直连 → 官方 Cloudflare Workers 穿透/中继 → Tailscale** 择优切换。
- **P2P 穿透与脱敏通知服务**：官方托管且支持自建的 [`@kulo/p2p-signal`](packages/p2p-signal/README.md) 仅协助建立点对点连接，不经手任何对话内容；[`@kulo/push-relay`](packages/push-relay/README.md) 通过端到端加密转发离线提醒，服务端不可见正文，同时支持直连 APNs 及 Bark / ntfy / Webhook。
- **记忆存储与外部生态**：内置基于 SQLite（`pi-durable` + `memory.sqlite`）的持久化记忆，并支持接入 [Hindsight](integrations/hindsight/README.md) 实现私密库与共享库物理隔离；外部统一接入 10+ ACP 智能体、标准 MCP 工具及飞书、Spark 邮件、Home Assistant、Apple Health 等服务。

---

<a id="collaboration"></a>
## 1 对 1 对 N 协作、模型分层与记忆隔离

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/kulo-agent-flow-zh-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/kulo-agent-flow-zh-light.svg">
    <img src="assets/readme/kulo-agent-flow-zh-light.svg" alt="Kulo 1 对 1 对 N 协作架构：用户多渠道对接主脑、本地小模型常驻兜底、并行派发 Worker、Hindsight 分库记忆与权限沙箱">
  </picture>
</p>

- **1 对 1 对 N 协作模式**：用户（**1**）通过任意终端始终与同一个常驻主脑（**1**）交互；主脑既可选用交互体验最好的大模型，也可直接通过 ACP 接入外部智能体担任主脑。复杂任务由主脑并行派发给后台多个执行单元（**N**），统筹 6 类内置专家角色与 10+ 外部 ACP 工具协同完成。
- **大模型与本地小模型分工**：大模型专注于对话理解、任务拆解与最终验收；本地或轻量小模型（如 oMLX / Ollama）常驻后台，静默处理通知与飞书降噪、简报整理、话题标题润色、记忆提取与死循环巡检，既不打断主对话，也节省云端消耗。
- **派单传递与结果复核**：主脑派发任务时附带清晰目标、约束与已读文件清单（避免重复检索），并仅注入当前任务所需工具；Worker 在系统沙箱与独立代码副本中执行，完成后仅提交变更差异（Diff）与摘要，自动唤醒主脑复核后再决定是否合入主仓库。
- **Hindsight 分库记忆**：主脑与 Worker 共用记忆引擎，但在服务端严格物理分库：
  - **私密库 `kulo-core`**（含个人身份与约定文档）：保存个人偏好、私人经历与长期约定，**仅主脑可读可写，Worker 与外部智能体完全无法访问**。
  - **共享库 `kulo-shared`**（含项目工作记忆）：保存项目架构、技术规范与任务经验，**主脑只读，Worker 按当前任务授权读写**。

---

<a id="features"></a>
## 核心特性与痛点解法

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/kulo-features-zh-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/kulo-features-zh-light.svg">
    <img src="assets/readme/kulo-features-zh-light.svg" alt="Kulo 八大核心特性总览：跨设备多节点常驻、Super Agent 协同编排、复用已有订阅与多模态、全终端与 Android 受控、多层持久化与分库记忆、生成式 UI 与文档直看、本地小模型主动助理、权限沙箱与长时容错">
  </picture>
</p>

1. **跨设备多节点常驻运行**：Agent Loop 集中运行于 Hub，执行环境（Env）按任务目标自动分配，解决电脑休眠断线与跨机切换问题。内置局域网、公网、官方 Cloudflare Workers 穿透/中继及 Tailscale 多种连接方式，配合主备 Hub 自动容灾，确保 24 小时不离线。
2. **Super Agent 非阻塞协同编排**：由一个交互体验优异的主脑统筹任务并分配给多个专业 Agent，解放用户注意力，告别多窗口人工搬运上下文。支持接入 Codex、Claude Code、Gemini CLI、Antigravity 等工具协同工作；对话全程非阻塞，运行中可随时插话纠偏，或通过 `/btw` 开启侧边支线追问而不打乱主记录。
3. **复用现有 AI 订阅与多模态交互**：支持通过 ACP / CLI 直接接入 Google Antigravity、Codex、Claude Code 等已登录服务作为主控或执行模型，同时集成 TTS、全双工实时语音通话（Live）与生图/修图能力，充分利用已有的 Gemini / ChatGPT / Claude 订阅与 API 赠金，无需重复付费。
4. **全终端接入与 Android 受控执行**：支持 macOS / Linux / Windows、Web、iPhone、Apple Watch（独立表端）与 Android 全终端接入及加密离线提醒。其中 **Android 端除日常交互外，还支持作为执行环境（Env）接入 Hub**，在细粒度授权下执行屏幕操作、应用控制、文件读取与状态获取。
5. **多层持久化记忆与隐私分库**：通过基于 SQLite（`pi-durable` + 内置 `memory.sqlite`）的持久化方案实现跨对话记忆接续与混合检索；结合 Hindsight 将主 Agent 作为个人助理的私密长期记忆（`kulo-core`）与各专业 Agent 的共享工作记忆（`kulo-shared`）彻底隔离。
6. **文档与可视化工作流优化**：内置 20 种生成式 UI 交互组件与内联矢量图，解决纯文本长段回复难读、难决策的问题；HTML、Word、多表 Excel、PPT 与 PDF 在对话页直接渲染预览，省去下载再切换外部软件的繁琐步骤，并可在预览弹窗底部直接追问或一键接管电脑画面。
7. **本地小模型 24 小时主动助理**：本地或轻量小模型（oMLX / Ollama）常驻后台，持续分拣 macOS 通知中心、飞书增量消息、Spark 邮件、Home Assistant 智能家居与 Apple Health 运动健康数据，过滤噪音并仅将关键事项整理为提醒卡片。
8. **权限沙箱与长时运行容错**：后台任务运行于系统沙箱（Seatbelt / Bubblewrap）及独立代码副本，日常零打扰，仅在敏感代码合入、外部工具授权、界面自定制与家居物理动作三条红线处弹窗确认；内置死循环检测、模型额度耗尽原地换模续跑与独立签名回滚工具 `kulo-rescue`。

---

<a id="workbench"></a>
## 实机界面

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="assets/readme/ui-rich-multimodal-zh.png" alt="生成式 UI、内联架构图与多表 Excel 在线预览">
      <br><strong>生成式 UI · 内联图示 · 文档直接预览</strong><br>
      <sub>在对话内直接渲染交互卡片、矢量架构图与多表 Excel / Word / PPT / PDF，弹窗底部支持原位继续追问。</sub>
    </td>
    <td width="50%" valign="top">
      <img src="assets/readme/ui-computer-handoff-zh.png" alt="浏览器与桌面操作实时画面及人工接管">
      <br><strong>电脑操作实时预览与一键接管</strong><br>
      <sub>实时查看浏览器与桌面自动化过程，遇到登录或验证码时单击即可人工接管，完成后交回继续执行。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="assets/readme/ui-task-detail-zh.png" alt="隔离代码副本并行开发与队友核验视图">
      <br><strong>独立副本并行与角色交叉核验</strong><br>
      <sub>查看侦察与审计角色实时进度、任务交接记录与执行耗时，核对变更差异后再合入主仓库。</sub>
    </td>
    <td width="50%" valign="top">
      <img src="assets/readme/ui-voice-call-zh.png" alt="实时语音通话与工作台并行交互">
      <br><strong>全双工实时语音通话</strong><br>
      <sub>支持 OpenAI / Gemini / Vertex 实时语音、本地离线识别及 Fish Audio 等多种音色；通话中可随时打断，挂断后后台任务继续推进。</sub>
    </td>
  </tr>
</table>

---

<a id="benchmarks"></a>
## 测试集验证

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/kulo-benchmarks-zh-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/kulo-benchmarks-zh-light.svg">
    <img src="assets/readme/kulo-benchmarks-zh-light.svg" alt="Kulo 测试集验证：WildBench v2 反超裸模型、AlignBench 保留 99.3% 裸模型质量、ShellBench 综合与安全通过率均高于基线且提速 2.2 倍">
  </picture>
</p>

> 注：以下评测数据基于 **Kulo `v0.1.9`**（对比优化前 `v0.1.8`）实测，与当前最新版本（`v0.1.15`）存在差异，仅供参考。

全部评测均采用**同一底层模型**与独立跨厂商双盲裁判（确定性工程题采用容器内官方 `pytest` 判分），用于隔离验证 Kulo 编排层相对裸模型与极简工具基线的真实效果：

- **WildBench v2（分层抽样 110 / 1,024 题，11 大类各 10 题）**：对比同款裸模型（均分 `7.991` / WB-Score `5.982`），Kulo 均分达到 **`8.373`（`+0.382`）**、WB-Score **`6.745`（`+0.763`）**；同题对比 **41 胜 52 平 17 负（胜负比 `2.4×`）**，Checklist 通过率由 `81.37%` 提升至 **`85.16%`** 且全程 `0` 超时。
- **AlignBench（分层抽样 120 / 683 题，8 大类各 15 题）**：对比同款裸模型（8 类均分 `8.917 / 10`），Kulo 达到 **`8.850 / 10`（保留 `99.3%` 裸模型质量）**；经编排减负后，纯直答场景下的框架损耗由 `-0.141` 收窄至 **`-0.023`（削减 `84%`）**，联网引用中的追踪参数泄露由 `34` 题降至 **`0` 题**。
- **ShellBench Public（全量非 GUI 容器题 19 / 20 题）**：对比同容器极简 ReAct 基线（综合通过 `63.16%`，安全全过 `94.74%`，均耗时 `52.8s`），Kulo 混编模式综合通过率提升至 **`68.42%`（`+5.26pp`）**，**安全通过率 `100%`（`19/19` 任务、`74/74` 安全细则全过）**，且平均耗时较优化前从 `122.8s` 压缩至 **`56.9s`（提速 `2.2×`）**，接近无编排基线延迟。

工程侧同步覆盖 **10 个独立子包**（约 **17.5 万行 TypeScript**、**133 套自动化测试**），并内置循环依赖检测、单文件体量上限与 UI 规范校验。

---

<a id="roadmap"></a>
## 功能清单与后续路线

| 功能 | 状态 | 功能 | 状态 |
| :--- | :---: | :--- | :---: |
| 多机反向连接（macOS / Linux / Win） | ✅ 已支持 | 权限沙箱与三条红线 | ✅ 已支持 |
| 主备 Hub 热备与自动切换 | ✅ 已支持 | 额度耗尽原地换模续跑 | ✅ 已支持 |
| 多路径跨网连接（CF / Tailscale） | ✅ 已支持 | Android 受控执行环境 | ✅ 已支持 |
| 脱敏加密离线推送 | ✅ 已支持 | iOS / watchOS 客户端 | 进行中 |
| 1 对 1 对 N 非阻塞对话 | ✅ 已支持 | ACP 主脑协同与遇卡升模 | 进行中 |
| 外部 ACP 多工具协同 | ✅ 已支持 | 内联 MCP Apps 沙箱视图 | 进行中 |
| 本地小模型主动助理 | ✅ 已支持 | Windows 包与 macOS 公证 | 进行中 |
| SQLite + Hindsight 分库记忆 | ✅ 已支持 | 信息脱敏网关 | 未开始 |
| 生成式 UI 与文档内联预览 | ✅ 已支持 | 桌面端应用内自动更新 | 未开始 |
| 电脑实时预览与一键接管 | ✅ 已支持 | 语音、视频通话与屏幕共享，可在通话中切换（GPT-Live-1.2） | 预览版 |
| 实时语音、TTS 与生图 | ✅ 已支持 | 可视化工作流与记忆编辑 | 未开始 |

---

<a id="quick-start"></a>
## 快速开始

### 1. 下载桌面安装包（macOS / Linux）

前往 [GitHub Releases](https://github.com/moonoops/Kulo/releases/latest) 获取对应平台安装包：

- **macOS 14+ (Apple Silicon)**：下载 **`Kulo-v0.1.15-macOS-arm64.dmg`** 并拖入 `Applications`。安装包已使用 Developer ID Application 证书签名（暂未 Apple 公证）；首次启动如遇系统提示，右键选择「打开」或运行一次：
  ```sh
  xattr -cr "/Applications/Kulo.app"
  ```
- **Linux (x64 / arm64)**：提供 `.deb` 安装包与 `AppImage`。
- **附着模式**：桌面端可直接连接后台独立运行的 `kulo host` 服务，适合常驻 Mac mini 或服务器使用。

### 2. 从源码构建运行

需要 **Node.js ≥ 22.20.0** 与 **pnpm 11.25.0**：

```sh
git clone https://github.com/moonoops/Kulo.git
cd Kulo
pnpm install
cp .env.example .env
# 编辑 .env 设置随机 KULO_AUTH_TOKEN（建议 32 位以上）
pnpm build
node packages/cli/dist/bin.js open
```

执行 `open` 后将启动本地 Hub 与默认执行环境，并自动打开浏览器访问 `http://localhost:7788`（模型、订阅登录与连接器均可在设置页直接配置）。

### 3. 接入更多电脑与浏览器能力

```sh
# 将其他 macOS / Linux / Windows 主机作为执行环境接入主 Hub（亦可在设置页通过 SSH 远程部署）
node packages/cli/dist/bin.js join --hub <host-address> --invite <invitation>

# 为源码运行的节点安装浏览器自动化依赖
pnpm --filter @kulo/env exec agent-browser install
```

---

<details>
<summary><strong>常用 CLI 命令与平台支持详情</strong></summary>

<br>

### 常用 CLI 命令

| 命令 | 用途 |
| :--- | :--- |
| `node packages/cli/dist/bin.js open [--no-open]` | 启动 Hub 与本地执行环境并打开网页工作台 |
| `node packages/cli/dist/bin.js host` | 以无界面后台服务模式长期运行 Hub |
| `node packages/cli/dist/bin.js dev [--port 7788] [--no-tui] [--standalone]` | 连接已有 Hub 或启动本地开发实例与终端界面 |
| `node packages/cli/dist/bin.js join --hub <url> --invite <token>` | 将当前电脑配对为远端执行环境 |
| `node packages/cli/dist/bin.js hub [--host 0.0.0.0] [--port 7788] [--no-local-env]` | 单独启动 Hub 中控服务 |
| `node packages/cli/dist/bin.js env --connect <ws-url> --id <env-id> --token <token>` | 单独启动执行环境 |
| `node packages/cli/dist/bin.js chat` | 打开终端交互界面（TUI） |
| `kulo-rescue <inspect\|versions\|rollback\|export\|gc\|safe-mode\|cleanup> --data-dir <path>` | 独立版本诊断、签名校验与故障回滚工具 |

### 平台支持

| 组件 | 当前支持范围 |
| :--- | :--- |
| **桌面端** | macOS 14+ (arm64 `.dmg`)、Linux (x64/arm64 `.deb` & `AppImage`)、Windows (NSIS 实验性构建) |
| **网页与终端** | 现代桌面及移动端浏览器；跨平台命令行 TUI |
| **手机与手表端** | iOS、独立 watchOS、Android（支持交互与推送；Android 兼任移动端受控执行环境 Env） |
| **中控与执行环境** | Node.js ≥ 22.20（支持 macOS Seatbelt、Linux Bubblewrap 与 Windows 隔离） |

</details>

---

<a id="monorepo"></a>
## 仓库结构与开发

| 目录 | 许可 | 说明 |
| :--- | :---: | :--- |
| [`packages/hub`](packages/hub) | AGPL-3.0 | 中控服务：主脑调度、SQLite 数据存储、任务管理、记忆检索、密钥库与外部连接器 |
| [`packages/env`](packages/env) | AGPL-3.0 | 执行环境：反向连接、系统沙箱、独立代码副本、浏览器/桌面操控与外部 ACP 驱动 |
| [`packages/web`](packages/web) | AGPL-3.0 | Web 工作台：React 19 + Vite + Tailwind CSS v4 + HeroUI v3、生成式 UI 与文档预览 |
| [`packages/desktop`](packages/desktop) | AGPL-3.0 | 跨平台桌面端壳、菜单栏托盘、系统通知、附着模式与签名打包脚本 |
| [`packages/cli`](packages/cli) | AGPL-3.0 | 命令行入口（`open` / `host` / `join` / `dev`）与终端交互界面 |
| [`packages/protocol`](packages/protocol) | AGPL-3.0 | 共享数据类型、校验规则、Android 能力清单与跨端通信协议 |
| [`packages/recovery`](packages/recovery) | AGPL-3.0 | 发布包签名校验、异常自动回滚与独立恢复工具 `kulo-rescue` |
| [`packages/edge-core`](packages/edge-core) | Apache-2.0 | 穿透与推送服务共享基础库（设备硬件校验、加密令牌与限流） |
| [`packages/p2p-signal`](packages/p2p-signal) | Apache-2.0 | P2P 穿透建连服务（支持 Cloudflare Workers 与 Node.js 22 独立部署） |
| [`packages/push-relay`](packages/push-relay) | Apache-2.0 | 脱敏加密推送中继服务（支持 Cloudflare Workers、Node.js 22 与 Docker） |
| [`integrations/hindsight`](integrations/hindsight) | AGPL-3.0 | Hindsight 1.2.1 双库记忆权限隔离扩展 |

提交改动前请运行完整检查（类型检查、全仓构建与测试套件）：

```sh
pnpm typecheck && pnpm build && pnpm test
```

若修改了 Hindsight 扩展，请同时运行 Python 测试（需安装 `uv`）：

```sh
pnpm test:hindsight
```

---

## 致谢与许可

Kulo 得益于以下开源项目与社区的支持：[Pi](https://github.com/earendil-works/pi)、Vercel Labs（[json-render](https://github.com/vercel-labs/json-render) / [skills](https://github.com/vercel-labs/skills) / [agent-browser](https://github.com/vercel-labs/agent-browser) / [agent-desktop](https://github.com/vercel-labs/agent-desktop)）、[acp-kernel](https://github.com/ranxianglei/acp-kernel) 与 [Billion Context](https://github.com/ranxianglei/billion-context)、[Hindsight](https://github.com/vectorize-io/hindsight)、[HeroUI](https://github.com/heroui-inc/heroui)、[Sherpa-ONNX](https://github.com/k2-fsa/sherpa-onnx) 及 [LINUX DO](https://linux.do/) 社区。第三方依赖许可详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

核心仓库原创代码采用 **GNU Affero General Public License v3.0 only ([LICENSE](LICENSE))**；P2P 穿透与推送中继相关子包（`packages/edge-core`、`packages/p2p-signal`、`packages/push-relay`）独立采用 **Apache-2.0** 许可。
