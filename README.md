<p align="center">
  <img src="packages/web/public/kulo-icon.png" width="84" alt="Kulo">
</p>

<h1 align="center">Kulo</h1>

<p align="center"><strong>Open-Source, Self-Hosted Personal Super Agent</strong></p>

<p align="center">
  English | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://kulo.dev/en/"><img src="https://img.shields.io/badge/website-kulo.dev-FF6B35?labelColor=111111" alt="Website kulo.dev"></a>
  <a href="https://github.com/moonoops/Kulo/releases"><img src="https://img.shields.io/github/v/release/moonoops/Kulo?color=FF6B35&labelColor=111111" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0%20%7C%20Edge%20Apache--2.0-111111?labelColor=292929" alt="License"></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows%20%7C%20iOS%20%7C%20watchOS%20%7C%20Android-111111?labelColor=292929" alt="Platforms">
  <img src="https://img.shields.io/badge/node-%E2%89%A522.24-059669?labelColor=111111" alt="Node.js >= 22.24">
</p>

<p align="center">
  <a href="https://kulo.dev/en/"><strong>Live Demo (kulo.dev)</strong></a> ·
  <a href="https://kulo.dev/en/downloads/">Downloads</a> ·
  <a href="https://kulo.dev/en/testflight/">TestFlight</a> ·
  <a href="https://kulo.dev/en/docs/quick-start/">Documentation</a>
</p>

<p align="center">
  <a href="#workspace">Interface</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#collaboration">Agents &amp; Memory</a> ·
  <a href="#capabilities">Capabilities</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#packages">Packages &amp; Eval</a>
</p>

<p align="center">
  <a href="https://kulo.dev/en/">
    <img src="assets/readme/hero-banner-en.webp" alt="Kulo — Open Source, Self-Hosted Personal Super Agent">
  </a>
  <br>
  <sub><em>Try the interactive PC/Mac, Phone, and Apple Watch workspace preview on <a href="https://kulo.dev/en/">kulo.dev</a>.</em></sub>
</p>

---

**Kulo** runs on your own devices and coordinates multiple AI agents in one workspace. Chat with an agent directly, run group discussions with structured `@` mentions, or let Kulo delegate work across your computers, phone, and external tools—keeping conversations, tasks, and memories in sync everywhere.

| Pillar | What Kulo Does |
| :--- | :--- |
| **Multi-Agent Orchestration** | Agents work in parallel across internal models, external ACP clients, and Personal Agents with scoped memory and optional local encryption. |
| **Multimodal Workspace** | Direct and group chats with original voice notes, full-duplex Live audio/video calls, Generative UI, and inline Office/PDF/HTML previews. |
| **Self-Hosted Device Network** | Primary + multi-standby Hubs, multi-path routing (LAN, IPv4/IPv6, self-hosted VPS relay, Tailscale, opt-in P2P/TURN), and encrypted offline alerts. |
| **Models & Subscriptions** | Combine API keys, built-in OAuth (Pi), and local CLIs (Antigravity, Claude Code, Codex, OpenCode, etc.) independently across Kulo's model layers. |

---

<a id="workspace"></a>
## Across Mac, iPhone & Apple Watch

<p align="center">
  <a href="https://kulo.dev/en/#interaction">
    <img src="assets/readme/ui-mac-en.webp" alt="Kulo PC and Mac Desktop Workbench showing agents, topics, inline HTML preview, quoted reply, and voice message">
  </a>
</p>

<p align="center">
  <a href="https://kulo.dev/en/#interaction">
    <img src="assets/readme/ui-mobile-watch-en.webp" alt="Kulo iPhone iOS and standalone Apple Watch watchOS interfaces">
  </a>
  <br>
  <sub><em>Same conversation, synced across PC/Mac, iPhone/iPad, Android, and standalone Apple Watch — <a href="https://kulo.dev/en/#interaction">click through the live multi-device demo on kulo.dev</a>.</em></sub>
</p>

---

<a id="architecture"></a>
## System Architecture & Device Network

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/kulo-architecture-en-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/kulo-architecture-en-light.svg">
    <img src="assets/readme/kulo-architecture-en-light.svg" alt="Kulo Self-Hosted Device Network and Edge Architecture">
  </picture>
</p>

- **Hub & Execution Split**: The Primary Hub (`@kulo/hub` on `Pi Durable`) owns conversations, tasks, full-history memory, and your credentials vault. Execution Environments (`@kulo/env` on `Pi Env`) run where your files live—on the Hub machine, remote macOS/Linux/Windows hosts (via `~/.ssh/config` one-click SSH deploy or `kulo join`), or Android devices under granular local permission groups.
- **Multi-Standby Hubs (Confirm Handover)**: Pair one or more always-on standby Hubs for incremental state sync over IPv4 or IPv6. If the primary host goes offline, inspect sync status and confirm handover—external project folders stay on their original execution devices.
- **Multi-Path Connectivity & Self-Hosted VPS Relays**: Connections automatically prefer **LAN direct → Public direct (IPv4/IPv6) → Self-hosted VPS relay → Tailscale / DERP → Opt-in official P2P / TURN**. A paired public VPS can toggle device relaying and call media relaying independently.
- **Opt-In, Zero-Payload Edge Services (`Apache-2.0`)**: Official `kulo.dev` services are disabled by default and fully self-hostable on Cloudflare Workers, Node.js 22, or Docker:
  - [`@kulo/p2p-signal`](packages/p2p-signal/README.md) assists with ICE signaling and bounded TURN fallback without storing payloads.
  - [`@kulo/push-relay`](packages/push-relay/README.md) forwards end-to-end encrypted APNs alerts with three lock-screen privacy levels (**Generic** / **Title only** / **Title & summary**; sensitive events automatically fall back to generic notices). Android delivers local alerts via a persistent foreground service; Bark, ntfy, Webhook, and Telegram are also supported.
  - [`@kulo/bridge-relay`](packages/bridge-relay/README.md) provides a zero-storage reverse HTTPS-to-WebSocket tunnel so cloud Personal Agents can reach a Hub behind NAT without exposing a public IP.

> Learn more on `kulo.dev`: [Devices & Mobile Pairing](https://kulo.dev/en/docs/devices-and-mobile/) · [Official Services & Privacy](https://kulo.dev/en/docs/official-services-privacy/)

---

<a id="collaboration"></a>
## Three-Layer Models, Multi-Agent & Scoped Memory

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/kulo-collaboration-en-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/kulo-collaboration-en-light.svg">
    <img src="assets/readme/kulo-collaboration-en-light.svg" alt="Kulo Three-Layer Models, Multi-Agent Collaboration, Evolver and Scoped RawRAG Memory">
  </picture>
</p>

- **Three Models Inside One Super Agent**: Configure Kulo's **Main model** (chat, task planning, verification, and delivery), **Subconscious model** (background message triage, memory updates, and group coordination—with no direct execution tools), and **Live model** (full-duplex voice, camera, and screen sharing) independently.
- **Internal, External ACP & Personal Agents**: Chat directly with any member or invite multiple agents into a group topic using `@` mentions. Connect local clients—including **Antigravity (`agy`)**, **Claude Code**, **Codex**, **OpenCode**, **Gemini CLI**, **DeepSeek Harness (DSH)**, **Hermes**, **OpenClaw**, or custom ACP clients—to reuse existing plans, and authorize cloud **Personal Agents** (**Meta Muse**, **GPT Dots**, **Grok Bot**) separately. Steer active work mid-run or use `/btw` for a side drawer without cluttering main history.
- **Evolver & Orchestrator**: **Orchestrator** manages long-term plans, subscriptions, and scheduled checks in the background without interrupting group chats. **Evolver** acts as an independent observer that reviews authorized records, proposes fixes, runs isolated experiments only with your approval, and lets you apply or roll back changes.
- **Full History & Scoped Memory (`RawRAG + SQLCipher`)**: The Hub stores original messages separately from summaries so changing models or harnesses leaves your history intact. **RawRAG** indexes turns with dates and speakers for keyword and semantic search (with optional local `llama.cpp` embedding/reranking and reindexing when switching embedding models). Access is enforced across four layers—**User Profile**, **Topic Memory**, **Task Memory**, and **Private Agent Notes** (never forwarded on delegation). Enable local SQLCipher database encryption and export encrypted backups paired with a separate recovery key.

> Learn more on `kulo.dev`: [Agents & Scoped Memory](https://kulo.dev/en/docs/agents-and-memory/)

---

<a id="capabilities"></a>
## Everyday Capabilities & Safety

| Area | Highlights |
| :--- | :--- |
| **Multimodal Audio & Video** | Full-duplex Live voice calls with camera and screen sharing (preview); original voice notes sent directly to audio-capable models preserving intonation, emphasis, and pauses; independently configurable ASR (including local Sherpa-ONNX) and TTS. |
| **Rich Workbench & Documents** | 20 interactive Generative UI components, inline SVG diagrams, and in-chat viewers for HTML, PDF, `.docx`, multi-sheet `.xlsx`, and `.pptx` with in-modal follow-up. |
| **Computer Use & Handoff** | Scoped browser and desktop automation on your chosen computer with live streaming preview and one-click mouse/keyboard takeover for logins or 2FA. |
| **Smart Quiet Hours & Ambient Inbox** | Define quiet hours in chat or settings (**Smart** urgency filtering or **Never interrupt**); triage macOS notifications, texts, email, Lark, Spark Mail, GitHub, Home Assistant, Apple Health, and MCP tools with per-agent access control. |
| **Built-In Search & Image Generation** | Free built-in Exa web search with verifiable source links (no API key required) plus in-chat image generation and reference-image editing. |
| **Isolation, Updates & Recovery** | macOS Seatbelt, Linux Bubblewrap, Windows restricted isolation, staged workspaces with diff review before merge, explicit confirmation on high-risk actions, signed auto-updates (`kulo update`), and standalone `kulo-rescue` rollback. |

---

<a id="quick-start"></a>
## Quick Start

### 1. Installers (Desktop, Server & Mobile)

Download signed builds from [kulo.dev/downloads](https://kulo.dev/en/downloads/) or [GitHub Releases](https://github.com/moonoops/Kulo/releases/latest):

- **macOS 14+ (Apple Silicon)**: Download `Kulo-0.3.0-darwin-arm64.dmg` and drag `Kulo.app` to `/Applications`. Official builds are signed with Developer ID Application (Hardened Runtime) and Apple notarized/stapled so they open directly. Launch standalone (starts a local Primary Hub and Execution Environment out of the box), or switch to **Attach Mode** to connect straight to an always-on `kulo host` running on a Mac mini or Linux server.
- **Windows 10/11 (x64, preview)**: Download `Kulo-Setup-0.3.0-win32-x64.exe` (per-user NSIS installer) and run the installer.
- **Linux (x64 / arm64)**:
  - **Desktop `.deb`** (Debian / Ubuntu): `sudo apt install ./Kulo-0.3.0-linux-amd64.deb` (or `Kulo-0.3.0-linux-arm64.deb`), which installs the desktop app and `/usr/bin/kulo` CLI.
  - **Headless Server Runtime**: Extract `Kulo-Runtime-0.3.0-linux-x64.tar.gz` (or `arm64.tar.gz`) and start `./Kulo-Runtime-0.3.0-linux-x64/bin/kulo-host`.
- **Android 11+ (`arm64-v8a`)**: Download `Kulo-Android-0.3.0-release-arm64.apk` from [GitHub Releases](https://github.com/moonoops/Kulo/releases/latest) or [kulo.dev/downloads](https://kulo.dev/en/downloads/) — serves as both a mobile companion app and an optional Execution Environment under granular permission groups.
- **iPhone, iPad & Apple Watch (iOS 17+ / iPadOS / watchOS 10+)**: Join via TestFlight at [kulo.dev/en/testflight](https://kulo.dev/en/testflight/).

### 2. Build from Source

Requires **Node.js ≥ 22.24.0** and **pnpm 12.31.0**:

```sh
git clone https://github.com/moonoops/Kulo.git
cd Kulo
pnpm install
cp .env.example .env
# Set a random KULO_AUTH_TOKEN (32+ chars recommended) in .env
pnpm build
node packages/cli/dist/bin.js open
```

`open` starts the Primary Hub and local execution environment, then opens `http://localhost:7788` where you can configure models, OAuth subscriptions, external ACP clients, and connectors.

### 3. Multi-Device Pairing, Updates & Recovery

```sh
# Pair another macOS / Linux / Windows computer (or use one-click ~/.ssh/config SSH deploy in Settings)
node packages/cli/dist/bin.js join --hub <host-address> --invite <invitation>

# Run as an always-on headless Hub on a Mac mini or Linux server
node packages/cli/dist/bin.js host

# Check for and apply signed Kulo updates (or use standalone kulo-rescue for diagnostics & rollback)
node packages/cli/dist/bin.js update --check
kulo-rescue inspect --data-dir <path>

# Install browser automation runtime on source nodes (optional)
pnpm --filter @kulo/env exec agent-browser install
```

<details>
<summary><strong>CLI Reference &amp; Platform Support</strong></summary>

<br>

#### CLI Reference

| Command | Purpose |
| :--- | :--- |
| `node packages/cli/dist/bin.js open [--no-open]` | Start Hub + local execution environment and open the Web UI |
| `node packages/cli/dist/bin.js host [--data-dir <dir>] [--key-file <file>]` | Run Hub as an always-on headless background service |
| `node packages/cli/dist/bin.js dev [--port 7788] [--no-tui] [--standalone]` | Connect to a paired Hub or run a local dev instance with TUI |
| `node packages/cli/dist/bin.js join --hub <url> --invite <token>` | Pair this machine as a remote execution environment |
| `node packages/cli/dist/bin.js hub [--host 0.0.0.0] [--port 7788] [--no-local-env]` | Run a standalone Hub server |
| `node packages/cli/dist/bin.js env --connect <ws-url> --id <env-id> --token <token>` | Run a standalone execution environment |
| `node packages/cli/dist/bin.js chat` | Open the interactive terminal client (TUI) |
| `node packages/cli/dist/bin.js update [--check] [--yes]` | Check for and apply signed Kulo updates |
| `kulo-rescue <inspect\|versions\|rollback\|export\|gc\|safe-mode\|cleanup> --data-dir <path>` | Standalone diagnostics, signature verification, and version rollback |

#### Platform Support

| Component | Current Scope |
| :--- | :--- |
| **Desktop** | macOS 14+ (`arm64` `.dmg`, signed & notarized), Windows 10/11 (`x64` NSIS, preview), Linux (`x64`/`arm64` `.deb` & headless `.tar.gz`) |
| **Web & CLI** | Modern desktop and mobile browsers; cross-platform terminal TUI |
| **Mobile & Watch** | iOS 17+, iPadOS, standalone watchOS 10+, Android 11+ (client + controlled Env) |
| **Execution Isolation** | Node.js ≥ 22.24 with macOS Seatbelt, Linux Bubblewrap, Windows restricted isolation, and staged workspaces |

See the full [CLI & Recovery Guide](https://kulo.dev/en/docs/cli-and-recovery/) on `kulo.dev`.

</details>

---

<a id="packages"></a>
## Repository Structure, Verification & Evaluation

| Package | License | Responsibility |
| :--- | :---: | :--- |
| [`packages/hub`](packages/hub) | AGPL-3.0 | Control plane: main/subconscious orchestration, SQLite + RawRAG memory, SQLCipher encryption, vault & connectors |
| [`packages/env`](packages/env) | AGPL-3.0 | Execution environment: outbound tunnel, OS sandboxes, staged copies, browser/desktop control & ACP drivers |
| [`packages/web`](packages/web) | AGPL-3.0 | Web workbench: React 19 + Vite + Tailwind CSS v4 + HeroUI v3, Generative UI & built-in file viewers |
| [`packages/desktop`](packages/desktop) | AGPL-3.0 | Desktop shell, tray, native notifications, attach mode, signed auto-updater & release packager |
| [`packages/cli`](packages/cli) | AGPL-3.0 | CLI entrypoint (`open` / `host` / `join` / `dev` / `update`) and terminal TUI |
| [`packages/protocol`](packages/protocol) | AGPL-3.0 | Shared domain types, validation schemas, Android capability catalog & wire contracts |
| [`packages/recovery`](packages/recovery) | AGPL-3.0 | Signed release manifest verification, automatic rollback & standalone `kulo-rescue` runtime |
| [`packages/edge-core`](packages/edge-core) | Apache-2.0 | Shared edge primitives (App Attest / Play Integrity verification, sealed tokens & rate limits) |
| [`packages/p2p-signal`](packages/p2p-signal/README.md) | Apache-2.0 | P2P ICE signaling & bounded TURN service (Cloudflare Workers or Node.js 22) |
| [`packages/push-relay`](packages/push-relay/README.md) | Apache-2.0 | End-to-end encrypted blind APNs push relay (Cloudflare Workers, Node.js 22, or Docker) |
| [`packages/bridge-relay`](packages/bridge-relay/README.md) | Apache-2.0 | Zero-storage reverse HTTPS-to-WebSocket tunnel for Personal Agents (Cloudflare Workers, Node.js 22, or Docker) |

### Verification & Local Replay Evaluation

Before opening a pull request, run the full typecheck, build, and automated test suite (on macOS, use the official standalone Node.js distribution matching CI's `22.24.0`, as isolation and recovery tests copy the Node binary into temporary directories):

```sh
pnpm typecheck && pnpm build && pnpm test
```

To verify Hub routing, delegation handoffs, artifact delivery, and candidate regressions deterministically offline, use the local replay harness (`pnpm eval:local`) documented in [`scripts/eval/README.md`](scripts/eval/README.md).

See also: [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md) · [Changelog](CHANGELOG.md)

---

<p align="center">
  <a href="https://kulo.dev/en/">
    <img src="assets/readme/closing-banner-en.webp" alt="One day, same as usual will be enough.">
  </a>
</p>

## Acknowledgements & License

Special thanks to everyone in the open-source community, early testers, contributors, and especially the **[LINUX DO](https://linux.do/)** community for continuous feedback, testing, and support.

Kulo builds upon outstanding open-source projects including [Pi](https://github.com/earendil-works/pi), Vercel Labs ([json-render](https://github.com/vercel-labs/json-render) / [skills](https://github.com/vercel-labs/skills) / [agent-browser](https://github.com/vercel-labs/agent-browser) / [agent-desktop](https://github.com/vercel-labs/agent-desktop)), [HeroUI](https://github.com/heroui-inc/heroui), [llama.cpp](https://github.com/ggml-org/llama.cpp), [Sherpa-ONNX](https://github.com/k2-fsa/sherpa-onnx), and [acp-kernel](https://github.com/ranxianglei/acp-kernel) & [Billion Context](https://github.com/ranxianglei/billion-context). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for retained attributions and dependency licenses.

Core original code is licensed under **GNU Affero General Public License v3.0 only ([LICENSE](LICENSE))**. Standalone edge service packages (`packages/edge-core`, `packages/p2p-signal`, `packages/push-relay`, `packages/bridge-relay`) are independently licensed under **Apache-2.0**.
