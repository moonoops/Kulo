# Third-party notices

Kulo's core original code is licensed under the GNU Affero General Public License,
version 3 only (`AGPL-3.0-only`); see [LICENSE](LICENSE). Standalone edge service
packages (`packages/edge-core`, `packages/p2p-signal`, `packages/push-relay`, and
`packages/bridge-relay`) are independently licensed under `Apache-2.0`. Third-party
code, documentation, runtimes, models, and services retain their own copyrights,
licenses, and terms. Kulo's license does not replace those terms or grant rights
to third-party services, accounts, or trademarks.

This file identifies the direct runtime dependencies, bundled upstream skill
material, and selected optional components used by this source revision. Package
versions below refer to the resolved dependencies in [pnpm-lock.yaml](pnpm-lock.yaml),
except where an integration pins a separately installed component. Dependencies
of those packages also retain their upstream licenses and notices. Preserve the
`LICENSE`, `COPYING`, `NOTICE`, and third-party notice files supplied with any
components you redistribute.

## Core libraries and tools

| Component | Version | Upstream | License / terms |
| --- | --- | --- | --- |
| `@earendil-works/pi-ai`, `pi-durable`, `pi-env`, `pi-mcp`, `pi-schema`, `pi-codemode`, `chord` | 1.12.0 each | [Pi](https://github.com/earendil-works/pi) | MIT; [retained notice](licenses/pi-LICENSE) |
| `@json-render/core`, `@json-render/react` | 0.24.0 each | [json-render](https://github.com/vercel-labs/json-render) | Apache-2.0 |
| `@heroui/react`, `@heroui/styles` | 3.2.9 each | [HeroUI](https://github.com/heroui-inc/heroui) | Apache-2.0 |
| Tabler Icons (selected device paths) | 3.62.0 | [Tabler](https://github.com/tabler/tabler-icons) | [MIT](licenses/tabler-icons-LICENSE) |
| `react`, `react-dom` | 19.3.1 each | [React](https://github.com/react/react) | MIT |
| `skills` | 1.12.2 | [Vercel Skills](https://github.com/vercel-labs/skills) | MIT; includes its own `ThirdPartyNoticeText.txt` |
| `agent-browser` | 0.45.1 | [agent-browser](https://github.com/vercel-labs/agent-browser) | Apache-2.0 |
| `agent-desktop` | 1.4.1 | [agent-desktop](https://github.com/vercel-labs/agent-desktop) | Apache-2.0 |
| `@anthropic-ai/claude-agent-sdk` | 0.3.358 | [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript) | Anthropic terms; [retained notice](licenses/claude-agent-sdk-0.3.358-LICENSE.md) |
| `ffmpeg-static` | 5.3.0 | [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static) | GPL-3.0-or-later for the npm package; downloaded FFmpeg binaries have their own applicable licenses |
| `sherpa-onnx-node` | 2.0.4 | [sherpa-onnx](https://github.com/csukuangfj/sherpa-onnx) | Apache-2.0; models and native dependencies have separate notices |

The Pi MIT notice credits Mario Zechner. Pi Schema also includes a TypeBox MIT
notice in its own `THIRD_PARTY_NOTICES/typebox-LICENSE`; that notice remains
applicable to the included TypeBox material.

## Other direct runtime dependencies

| Component | Version | Upstream | License |
| --- | --- | --- | --- |
| `@brave/brave-search-mcp-server` | 2.2.0 | [Brave Search MCP Server](https://github.com/brave/brave-search-mcp-server) | MIT |
| `@modelcontextprotocol/sdk` | 1.32.3 | [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) | MIT |
| `@mozilla/readability` | 0.6.0 | [Readability](https://github.com/mozilla/readability) | Apache-2.0 |
| `acorn` | 8.19.2 | [Acorn](https://github.com/acornjs/acorn) | MIT |
| `better-sqlite3-multiple-ciphers` | 13.2.0 | [better-sqlite3-multiple-ciphers](https://github.com/m4heshd/better-sqlite3-multiple-ciphers) | MIT |
| `https-proxy-agent` | 9.1.0 | [Proxy Agents](https://github.com/TooTallNate/proxy-agents) | MIT |
| `linkedom` | 0.18.15 | [LinkeDOM](https://github.com/WebReflection/linkedom) | ISC |
| `pi-web-access` | 0.49.0 | [pi-web-access](https://github.com/nicobailon/pi-web-access) | MIT |
| `pnpm` | 12.31.0 | [pnpm](https://github.com/pnpm/pnpm) | MIT |
| `undici` | 8.14.1 | [Undici](https://github.com/nodejs/undici) | MIT |
| `ws` | 8.23.4 | [ws](https://github.com/websockets/ws) | MIT |
| `yaml` | 2.9.1 | [YAML](https://github.com/eemeli/yaml) | ISC |
| `zod` | 4.6.7 | [Zod](https://github.com/colinhacks/zod) | MIT |
| `@internationalized/date` | 3.12.4 | [React Spectrum](https://github.com/adobe/react-spectrum) | Apache-2.0 |
| `@react-aria/ssr` | 3.10.1 | [React Spectrum](https://github.com/adobe/react-spectrum) | Apache-2.0 |
| `@react-aria/utils` | 3.34.1 | [React Spectrum](https://github.com/adobe/react-spectrum) | Apache-2.0 |
| `react-aria` | 3.54.0 | [React Spectrum](https://github.com/adobe/react-spectrum) | Apache-2.0 |
| `react-aria-components` | 1.23.0 | [React Spectrum](https://github.com/adobe/react-spectrum) | Apache-2.0 |
| `pdfjs-dist` | 6.5.438 | [PDF.js](https://github.com/mozilla/pdf.js) | Apache-2.0 |
| `qrcode.react` | 4.2.0 | [qrcode.react](https://github.com/zpao/qrcode.react) | ISC |
| `react-markdown` | 10.1.0 | [react-markdown](https://github.com/remarkjs/react-markdown) | MIT |
| `remark-cjk-friendly` | 2.3.6 | [markdown-cjk-friendly](https://github.com/tats-u/markdown-cjk-friendly) | MIT |
| `remark-cjk-friendly-gfm-strikethrough` | 2.3.5 | [markdown-cjk-friendly](https://github.com/tats-u/markdown-cjk-friendly) | MIT |
| `remark-gfm` | 4.0.1 | [remark-gfm](https://github.com/remarkjs/remark-gfm) | MIT |
| `shiki` | 4.8.2 | [Shiki](https://github.com/shikijs/shiki) | MIT |

## Bundled skill documentation

Kulo includes the following upstream skill documentation. Each skill directory
contains its license and a `PROVENANCE.json` recording the source revision and
file hashes. Upstream executable scripts and templates are not part of these
copied skill documents.

| Kulo skill directory | Upstream and pinned revision | Retained license |
| --- | --- | --- |
| `browser-automation` | [agent-browser 0.45.1](https://github.com/vercel-labs/agent-browser/tree/d0f06133e8e30f699c6ac7d435e4dd04c899beea/skill-data/core) | [Apache-2.0](packages/hub/skills/browser-automation/LICENSE) |
| `desktop-automation` | [agent-desktop 1.4.1](https://github.com/vercel-labs/agent-desktop/blob/e00ed7ab4b53e5dbbe2a01600783b33ca97fbd29/crates/core/src/commands/skills.rs) | [Apache-2.0](packages/hub/skills/desktop-automation/LICENSE) |
| `diagram-design` | [diagram-design 2.6](https://github.com/cathrynlavery/diagram-design/tree/d74d8c2d0c78a9e1efd43137f6a9a51182a8b5f0/skills/diagram-design) | [MIT](packages/hub/skills/diagram-design/LICENSE) |

## Claude Agent SDK and external agents

The Env package depends on `@anthropic-ai/claude-agent-sdk` **0.3.358**. Its
[license notice](licenses/claude-agent-sdk-0.3.358-LICENSE.md) reserves Anthropic's
rights and refers to [Anthropic's legal agreements](https://code.claude.com/docs/en/legal-and-compliance).
It is not licensed by Kulo under AGPL, MIT, or Apache-2.0. Its use and any
redistribution remain subject to the applicable Anthropic terms.

External agent clients and services invoked through Kulo, including separately
installed Codex or other command-line agents, retain their own licenses,
authentication requirements, and service terms. Support for invoking a client
does not mean that client or its hosted service is included in this repository.

## FFmpeg and speech components

Kulo uses `ffmpeg-static` **5.3.0** to locate an FFmpeg executable for audio
decoding. The npm package declares `GPL-3.0-or-later` and supplies a GPLv3
`LICENSE`. The platform-specific executable downloaded by that package is a
separate FFmpeg build; the package documentation explicitly assigns it its own
applicable license. Preserve that build's `ffmpeg.LICENSE` and accompanying
notices when redistributing it.

FFmpeg's license depends on the code and optional libraries enabled in the
particular build. Kulo invokes the executable as a subprocess. The npm package's
license field alone does not determine the license of a downloaded binary or the
licensing status of a complete application distribution. Distributors must
identify the exact FFmpeg build they ship and meet its applicable notice and
corresponding-source requirements. See [FFmpeg's license information](https://www.ffmpeg.org/legal.html)
and the [ffmpeg-static sources and binary provenance](https://github.com/eugeneware/ffmpeg-static).

The local speech engine uses `sherpa-onnx-node` **2.0.4** (Apache-2.0). Its native
libraries retain their own notices. The optional speech-model download is
`sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17` from
[sherpa-onnx's model releases](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models).
Kulo extracts the model archive's `LICENSE` and `README.md` alongside the model
and tokenizer. Those model terms apply independently of the engine's license.

## Desktop runtimes

- **llama.cpp b13718** provides the local embedding and reranking server.
  The [runtime manifest](packages/hub/native/llama-manifest.json) pins each
  [upstream build](https://github.com/ggml-org/llama.cpp/releases/tag/b13718).
  Keep its MIT license and the notices for the packaged libraries.
- **Electron 45.8.2**: [Electron](https://github.com/electron/electron) is MIT
  licensed and includes Chromium and other components with their own notices.
  Keep the license and third-party notices supplied with the exact Electron
  distribution used to build a desktop release.
- **Node.js**: the desktop packager copies the build's standalone Node.js runtime
  and its complete license file as `NODE-LICENSE`. The Node.js version depends on
  the build runtime. Node.js and its included dependencies retain the terms in
  that file; see [Node.js](https://github.com/nodejs/node).

The license snapshots in `licenses/` and the licenses alongside bundled skills
supplement the original component notices. They do not replace notices for a
different dependency version, native payload, model, or service selected by a
particular installation.
