<p align="center">
  <img src="packages/web/public/kulo-icon.png" width="88" alt="Kulo">
</p>

<h1 align="center">Kulo</h1>

<p align="center"><strong>Self-Hosted, Cross-Device Personal Multi-Agent Hub</strong></p>

<p align="center">
  English | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/moonoops/Kulo/releases"><img src="https://img.shields.io/github/v/release/moonoops/Kulo?color=blue" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPLv3%20%7C%20Edge%20Apache--2.0-blue" alt="License"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows%20%7C%20iOS%20%7C%20watchOS%20%7C%20Android-111827" alt="Platforms">
  <img src="https://img.shields.io/badge/node-%E2%89%A522.20-059669" alt="Node.js >= 22.20">
</p>

<p align="center">
  <a href="#architecture">Architecture</a> ·
  <a href="#collaboration">1-to-1-to-N Model</a> ·
  <a href="#features">Core Features</a> ·
  <a href="#workbench">Workbench</a> ·
  <a href="#benchmarks">Validation</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="#quick-start">Quick Start</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark-en.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/hero-light-en.png">
    <img src="assets/readme/hero-dark-en.png" alt="Kulo workbench with persistent main brain, Generative UI scorecard, proactive cards, parallel tasks, and live Computer Handoff">
  </picture>
  <br>
  <sub><em>Kulo workbench (adapts automatically to dark/light themes): persistent main brain, Generative UI cards, proactive alerts, parallel cross-device tasks, and live Computer Handoff.</em></sub>
</p>

---

**Kulo** unifies AI tools across your computers, mobile devices, and local coding CLIs under a single always-on brain. You talk to one continuous assistant from any device; it delegates work in parallel to built-in specialist roles and external ACP agents across your machines, covering coding, device automation, inline document previews, live voice, and proactive daily briefings.

---

<a id="architecture"></a>
## System Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/kulo-architecture-en-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/kulo-architecture-en-light.svg">
    <img src="assets/readme/kulo-architecture-en-light.svg" alt="Kulo System Architecture: Client Interfaces, P2P & Private Push Services, Primary/Standby Hub, Memory Store, Multi-Device Execution Env, External ACP & MCP">
  </picture>
</p>

- **Hub & Execution Split**: The agent loop runs centrally on the Primary Hub (`@kulo/hub`), which owns SQLite conversation/task state and credentials. Execution Environments (`@kulo/env`) run on computers and Android devices, selected on demand per task and attached outbound—no public IP required. Every Hub includes a local environment and scales out anytime.
- **Active-Standby Failover**: Pair a Standby Hub for live incremental state sync and automatic failover if the primary host goes offline, with split-brain protection and lossless failback on recovery.
- **All Clients + Android Env Control**: Desktop, Web, terminal CLI, iPhone, standalone Apple Watch, and Android all connect seamlessly. iOS and watchOS handle chat, encrypted notifications, and Apple Health sync; **Android can also operate as a Hub-controlled Execution Environment (Env)** under granular permission groups. Routing automatically prefers **LAN → Public → Official Cloudflare Workers P2P/Relay → Tailscale**.
- **P2P & Private Push Services**: Official and self-hostable [`@kulo/p2p-signal`](packages/p2p-signal/README.md) assists only with P2P connection setup and never forwards payloads. [`@kulo/push-relay`](packages/push-relay/README.md) delivers end-to-end encrypted alerts without reading plaintext content, alongside direct APNs and Bark / ntfy / Webhook.
- **Memory & Integrations**: Built-in SQLite memory (`pi-durable` + `memory.sqlite`) provides cross-chat continuity, with optional [Hindsight](integrations/hindsight/README.md) dual-bank isolation. Connects to 10+ external ACP agents, standard MCP servers, and personal apps (Lark/Feishu, Spark Mail, Home Assistant, Apple Health).

---

<a id="collaboration"></a>
## 1-to-1-to-N Collaboration, Model Tiering & Memory Isolation

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/kulo-agent-flow-en-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/kulo-agent-flow-en-light.svg">
    <img src="assets/readme/kulo-agent-flow-en-light.svg" alt="Kulo 1-to-1-to-N Agents, Model Tiering and Memory Split: multi-channel user input, Main Brain with Local Small Model backend, parallel Workers, Hindsight dual-bank permissions and sandbox">
  </picture>
</p>

- **1-to-1-to-N Model**: One user (**1**) connects across desktop, mobile, voice, or alerts to a single persistent Main Brain (**1**)—driven either by a frontier model or an external ACP agent acting as Main Brain. Complex goals fan out in parallel to **N** background workers across 6 built-in roles and 10+ external ACP tools.
- **Frontier Brain + Local Small Model**: Frontier models handle planning, complex implementation, and verification. A local or lightweight model (oMLX / Ollama) runs silently in the background to triage notifications and Feishu messages, build proactive briefings, polish topic titles, extract memories, and patrol running tasks for loops—without blocking the main chat or wasting cloud tokens.
- **Clean Task Handoff & Review**: Outbound tasks pass clear objectives, constraints, and already-read file lists to avoid redundant reads, injecting only task-scoped tools. Workers run inside OS sandboxes on isolated workspace copies and return staged diffs and summaries, automatically waking the main brain to review before merging.
- **Hindsight Dual-Bank Memory**: The Main Brain and Workers share one memory engine split into two server-enforced banks:
  - **Private Bank (`kulo-core` + identity docs)**: Stores personal preferences, agreements, and private history. **Main Brain: Read/Write · Workers & external agents: No access.**
  - **Shared Bank (`kulo-shared` + working memory)**: Stores project architecture, conventions, and reusable task context. **Main Brain: Read-only · Workers: Task-scoped Read/Write.**

---

<a id="features"></a>
## Core Features & Solutions

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/kulo-features-en-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/kulo-features-en-light.svg">
    <img src="assets/readme/kulo-features-en-light.svg" alt="Kulo 8 Core Features: Always-On Multi-Device, Super Agent Orchestration, Reuse AI Subscriptions, All Clients + Android Env, Layered Split Memory, GenUI & Inline Documents, Local Small-Model Assistant, Sandboxes & Resilience">
  </picture>
</p>

1. **Always-On Multi-Device Execution**: The agent loop runs centrally on the Hub while Execution Environments (Envs) are selected on demand across machines—keeping long-running tasks alive even when a laptop sleeps. Supports LAN, public TLS, official Cloudflare Workers P2P/relay, and Tailscale, plus active-standby Hub failover.
2. **Super Agent Non-Blocking Orchestration**: One responsive main brain plans and delegates work to multiple agents simultaneously, freeing your attention from babysitting tabs. Coordinates Codex, Claude Code, Gemini CLI, and Antigravity in one workflow; interrupt or steer active tasks anytime, or open `/btw` side drawers without cluttering main history.
3. **Reuse Existing AI Subscriptions & Multimodal Tools**: Connect Google Antigravity, Codex, Claude Code, and other logged-in tools via ACP/CLI as workers or the main brain, alongside TTS, full-duplex Live voice, and image generation—maximizing existing Gemini, ChatGPT, and Claude subscriptions and API credits.
4. **All Clients + Controlled Android Execution**: Access Kulo from macOS, Linux, Windows, Web, iPhone, standalone Apple Watch, and Android with encrypted offline push alerts. **Android also doubles as a Hub-controlled Execution Environment (Env)** with granular permissions for screen actions, apps, files, notifications, and device state.
5. **Layered Persistent & Split Memory**: SQLite persistence (`pi-durable` + built-in `memory.sqlite`) maintains continuity across topics and devices. Optional Hindsight splits private personal-assistant memory (`kulo-core`) from specialist worker memory (`kulo-shared`) at the server boundary.
6. **Generative UI & Inline Document Workflows**: 20 interactive Generative UI components and inline SVG diagrams replace dense Markdown walls. HTML, Word, multi-sheet Excel, PowerPoint, and PDF files render directly inside chat—no download-and-switch loops—with in-modal follow-up chat and one-click computer takeover.
7. **Local Small-Model 24/7 Assistant**: Local or lightweight models (oMLX / Ollama) run quietly in the background to triage macOS notifications, Feishu messages, Spark Mail, Home Assistant states, and Apple Health data into concise actionable cards.
8. **OS Sandboxes & Long-Run Resilience**: Workers execute inside Seatbelt/Bubblewrap sandboxes and isolated workspace copies. Routine actions run silently while three redlines (sensitive merges, external agent permissions, UI self-customization / physical smart-home actions) always require confirmation. Includes loop guards, in-place model swap on quota exhaustion, and standalone `kulo-rescue` rollback.

---

<a id="workbench"></a>
## Real Workbench UI

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="assets/readme/ui-rich-multimodal-en.png" alt="Generative UI, Inline SVG Diagram and Multi-Sheet Excel Preview">
      <br><strong>Generative UI · Inline SVG · Built-In File Viewers</strong><br>
      <sub>Render interactive cards, architecture diagrams, and multi-sheet <code>.xlsx</code>, <code>.docx</code>, <code>.pptx</code>, and PDFs directly in chat, with in-modal follow-up.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="assets/readme/ui-computer-handoff-en.png" alt="Live Computer Automation and One-Click Handoff">
      <br><strong>Live Computer Preview &amp; One-Click Handoff</strong><br>
      <sub>Watch browser and desktop tasks in real time; click once to take over for login or 2FA, then hand control back to continue.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="assets/readme/ui-task-detail-en.png" alt="Isolated Parallel Tasks and Teammate Audit View">
      <br><strong>Isolated Copies &amp; Cross-Role Review</strong><br>
      <sub>Track Scout and Checker teammate progress, shared handoff notes, and task durations; inspect diffs before merging into the repository.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="assets/readme/ui-voice-call-en.png" alt="Full-Duplex Live Voice Calls Alongside Workbench">
      <br><strong>Full-Duplex Live Voice Calls</strong><br>
      <sub>Supports OpenAI, Gemini, and Vertex Live voice alongside offline speech recognition and Fish Audio / OpenAI / Gemini / MiniMax TTS; background work continues after hang-up.</sub>
    </td>
  </tr>
</table>

---

<a id="benchmarks"></a>
## Benchmark Validation

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/kulo-benchmarks-en-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/kulo-benchmarks-en-light.svg">
    <img src="assets/readme/kulo-benchmarks-en-light.svg" alt="Kulo Benchmark Validation: WildBench v2 exceeds bare model, AlignBench retains 99.3% bare fidelity, ShellBench beats baseline in pass rate and safety at 2.2x lower latency">
  </picture>
</p>

> Note: The results below were measured on **Kulo `v0.1.9`** (compared against `v0.1.8`) and differ from the latest release (`v0.1.15`); provided for reference only.

All evaluations use the **same underlying model** under independent cross-vendor double-blind judging (plus official in-container `pytest` scoring for deterministic engineering tasks) to isolate the net impact of Kulo's orchestration layer against bare models and minimal ReAct baselines:

- **WildBench v2 (stratified sample: 110 / 1,024 tasks, 10 per category)**: Compared to the bare model (`7.991` mean / `5.982` WB-Score), Kulo reaches **`8.373` (`+0.382`)** and **`6.745` WB-Score (`+0.763`)**, achieving **41 wins, 52 ties, and 17 losses (`2.4×` win ratio)**, lifting checklist pass rate from `81.37%` to **`85.16%`** with `0` timeouts.
- **AlignBench (stratified sample: 120 / 683 tasks, 15 per category)**: Compared to the bare model (`8.917 / 10` across 8 categories), Kulo scores **`8.850 / 10` (`99.3%` bare fidelity)**; after orchestration slimming, pure direct-answer overhead dropped from `-0.141` to **`-0.023` (`-84%`)**, and URL tracking-parameter leaks fell from `34` tasks to **`0`**.
- **ShellBench Public (full non-GUI container suite: 19 / 20 tasks)**: Compared to the in-container minimal ReAct baseline (`63.16%` combined pass, `94.74%` safety pass, `52.8s` mean latency), Kulo hybrid mode reaches **`68.42%` (`+5.26pp`)** with **`100%` safety pass (`19/19` tasks, `74/74` safety rubrics)** while cutting mean latency from `122.8s` down to **`56.9s` (`2.2×` faster)**.

The monorepo spans **10 packages** (**~175k LOC TypeScript**, **133 test suites**) with automated checks for module cycles, file-size limits, and UI layout/typography contracts.

---

<a id="roadmap"></a>
## Feature Status & Roadmap

| Feature | Status | Feature | Status |
| :--- | :---: | :--- | :---: |
| Multi-machine tunnels (macOS/Linux/Win) | ✅ Supported | OS sandboxes & 3 redlines | ✅ Supported |
| Active-standby Hub failover | ✅ Supported | In-place model swap on quota hit | ✅ Supported |
| Multi-path routing (CF / Tailscale) | ✅ Supported | Android controlled Env | ✅ Supported |
| Encrypted blind offline push | ✅ Supported | iOS & watchOS client apps | In Progress |
| 1-to-1-to-N non-blocking chat | ✅ Supported | ACP brain & stall escalation | In Progress |
| External ACP multi-agent coordination | ✅ Supported | Inline MCP Apps sandbox views | In Progress |
| Local small-model proactive assistant | ✅ Supported | Windows installer & macOS notarization | In Progress |
| SQLite + Hindsight split memory | ✅ Supported | PII redaction gateway | Not Started |
| GenUI & inline Office / PDF / HTML | ✅ Supported | In-app desktop auto-updater | Not Started |
| Live computer preview & handoff | ✅ Supported | Switch between voice, video and screen sharing in a GPT-Live-1.2 call | Preview |
| Live voice, TTS & image generation | ✅ Supported | Visual workflow & memory editor | Not Started |

---

<a id="quick-start"></a>
## Quick Start

### 1. Desktop Installers (macOS / Linux)

Download packages from [GitHub Releases](https://github.com/moonoops/Kulo/releases/latest):

- **macOS 14+ (Apple Silicon)**: Download **`Kulo-v0.1.15-macOS-arm64.dmg`** and drag `Kulo.app` into `Applications`. Signed with a Developer ID Application certificate (not yet Apple-notarized); on first launch, right-click **Open** or run once:
  ```sh
  xattr -cr "/Applications/Kulo.app"
  ```
- **Linux (x64 / arm64)**: Available as `.deb` packages and `AppImage`.
- **Attach Mode**: Desktop apps can attach directly to a standalone `kulo host` running on a Mac mini or Linux server.

### 2. Build from Source

Requires **Node.js ≥ 22.20.0** and **pnpm 11.25.0**:

```sh
git clone https://github.com/moonoops/Kulo.git
cd Kulo
pnpm install
cp .env.example .env
# Set a random KULO_AUTH_TOKEN (32+ chars recommended) in .env
pnpm build
node packages/cli/dist/bin.js open
```

`open` starts the Hub and local execution environment, then opens `http://localhost:7788` (models, OAuth subscriptions, and connectors are configured directly in Settings).

### 3. Add More Computers & Browser Runtime

```sh
# Pair another macOS / Linux / Windows computer as an execution environment (SSH remote install also available in Settings)
node packages/cli/dist/bin.js join --hub <host-address> --invite <invitation>

# Install browser automation runtime on source nodes
pnpm --filter @kulo/env exec agent-browser install
```

---

<details>
<summary><strong>CLI Reference &amp; Platform Support</strong></summary>

<br>

### CLI Reference

| Command | Purpose |
| :--- | :--- |
| `node packages/cli/dist/bin.js open [--no-open]` | Start Hub + local execution environment and open the Web UI |
| `node packages/cli/dist/bin.js host` | Run Hub as a headless always-on background service |
| `node packages/cli/dist/bin.js dev [--port 7788] [--no-tui] [--standalone]` | Connect to a paired Hub or run a local instance with TUI |
| `node packages/cli/dist/bin.js join --hub <url> --invite <token>` | Pair this machine as a remote execution environment |
| `node packages/cli/dist/bin.js hub [--host 0.0.0.0] [--port 7788] [--no-local-env]` | Run a standalone Hub server |
| `node packages/cli/dist/bin.js env --connect <ws-url> --id <env-id> --token <token>` | Run a standalone execution environment |
| `node packages/cli/dist/bin.js chat` | Open the interactive terminal client (TUI) |
| `kulo-rescue <inspect\|versions\|rollback\|export\|gc\|safe-mode\|cleanup> --data-dir <path>` | Independent diagnostics, signature verification, and rollback tool |

### Platform Support

| Component | Current Scope |
| :--- | :--- |
| **Desktop** | macOS 14+ (arm64 `.dmg`), Linux (x64/arm64 `.deb` & `AppImage`), Windows (experimental NSIS installer) |
| **Web & CLI** | Modern desktop and mobile browsers; cross-platform terminal TUI |
| **Mobile & Watch** | iOS, standalone watchOS, Android (chat & encrypted push; Android also acts as a Hub-controlled Env) |
| **Hub & Env Runtime** | Node.js ≥ 22.20 (macOS Seatbelt, Linux Bubblewrap, Windows restricted isolation) |

</details>

---

<a id="monorepo"></a>
## Repository Structure & Development

| Package | License | Responsibility |
| :--- | :---: | :--- |
| [`packages/hub`](packages/hub) | AGPL-3.0 | Central Hub: main brain scheduling, SQLite storage, tasks, memory search, vault & connectors |
| [`packages/env`](packages/env) | AGPL-3.0 | Execution environment: outbound tunnel, OS sandboxes, isolated copies, browser/desktop control & ACP drivers |
| [`packages/web`](packages/web) | AGPL-3.0 | Web workbench: React 19 + Vite + Tailwind CSS v4 + HeroUI v3, Generative UI & built-in file viewers |
| [`packages/desktop`](packages/desktop) | AGPL-3.0 | Cross-platform desktop shell, tray, native notifications, attach mode & release packager |
| [`packages/cli`](packages/cli) | AGPL-3.0 | CLI entrypoint (`open` / `host` / `join` / `dev`) and terminal TUI |
| [`packages/protocol`](packages/protocol) | AGPL-3.0 | Shared domain types, validation schemas, Android capability catalog & protocol contracts |
| [`packages/recovery`](packages/recovery) | AGPL-3.0 | Signed release verification, automatic rollback & standalone `kulo-rescue` runtime |
| [`packages/edge-core`](packages/edge-core) | Apache-2.0 | Shared utilities for P2P and push services (device attestation, sealed tokens & rate limits) |
| [`packages/p2p-signal`](packages/p2p-signal) | Apache-2.0 | P2P connection signaling service (Cloudflare Workers or Node.js 22) |
| [`packages/push-relay`](packages/push-relay) | Apache-2.0 | Encrypted blind push relay service (Cloudflare Workers, Node.js 22, or Docker) |
| [`integrations/hindsight`](integrations/hindsight) | AGPL-3.0 | In-process dual-bank memory authorization extension for Hindsight 1.2.1 |

Run the full verification suite before opening a PR (typecheck, build, and tests):

```sh
pnpm typecheck && pnpm build && pnpm test
```

If modifying the Hindsight extension, also run its Python test suite (requires `uv`):

```sh
pnpm test:hindsight
```

---

## Acknowledgements & License

Built on [Pi](https://github.com/earendil-works/pi), Vercel Labs ([json-render](https://github.com/vercel-labs/json-render) / [skills](https://github.com/vercel-labs/skills) / [agent-browser](https://github.com/vercel-labs/agent-browser) / [agent-desktop](https://github.com/vercel-labs/agent-desktop)), [acp-kernel](https://github.com/ranxianglei/acp-kernel) & [Billion Context](https://github.com/ranxianglei/billion-context), [Hindsight](https://github.com/vectorize-io/hindsight), [HeroUI](https://github.com/heroui-inc/heroui), [Sherpa-ONNX](https://github.com/k2-fsa/sherpa-onnx), and [LINUX DO](https://linux.do/). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for retained attributions.

Core original code is licensed under **GNU Affero General Public License v3.0 only ([LICENSE](LICENSE))**. Standalone P2P signaling and push relay packages (`packages/edge-core`, `packages/p2p-signal`, `packages/push-relay`) are licensed under **Apache-2.0**.
