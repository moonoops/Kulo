# Contributing to Kulo

Thank you for your interest in contributing to [Kulo](README.md) ([kulo.dev](https://kulo.dev/en/)).

## Prerequisites

- **Node.js ≥ 22.24.0** (on macOS, install the official standalone Node.js distribution matching CI `22.24.0`; isolation and recovery tests copy the Node binary to a temporary directory, where dynamically linked installs can fail to start)
- **pnpm 12.31.0** (`corepack enable`)

## Local Development

```sh
git clone https://github.com/moonoops/Kulo.git
cd Kulo
pnpm install
cp .env.example .env
# Set a random KULO_AUTH_TOKEN (32+ chars recommended) in .env
pnpm build
node packages/cli/dist/bin.js open
```

Useful scripts:

- `pnpm dev` — build and run the local development Hub + TUI
- `pnpm web:dev` — start the Vite dev server for `@kulo/web`
- `pnpm desktop:dev` — launch the Electron desktop shell against the local build
- `pnpm eval:local` — run deterministic offline replay evaluation (see [`scripts/eval/README.md`](scripts/eval/README.md))

## Before Opening a Pull Request

Run the full verification suite from the repository root:

```sh
pnpm typecheck && pnpm build && pnpm test
```

The test suite automatically checks:

- Module dependency boundaries and runtime cycle prevention (`tests/kulo-module-cycles.test.ts`)
- Source file size limits (`tests/kulo-file-size-ratchet.test.ts`)
- Web UI HeroUI v3, layout, focus, and typography guardrails (`tests/kulo-*-appearance.test.ts`, `tests/kulo-heroui-guard.test.ts`)

### Guidelines

- Keep pull requests focused and include regression tests for behavioral changes.
- Never commit `.env` files, personal device names, private IPs, certificates, or credentials.
- For UI changes in `packages/web`, use React 19 + Tailwind CSS v4 + HeroUI v3 semantic tokens and verify both light and dark themes plus narrow viewports.
- Core packages are licensed under **AGPL-3.0-only** ([LICENSE](LICENSE)); standalone edge services (`packages/edge-core`, `packages/p2p-signal`, `packages/push-relay`, `packages/bridge-relay`) are licensed under **Apache-2.0**. Contributions follow the license of the modified package.
