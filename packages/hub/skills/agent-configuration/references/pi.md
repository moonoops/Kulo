# Pi (`@earendil-works/pi-coding-agent`)

## Install & Sign In (on the host machine)

```bash
npm install -g @earendil-works/pi-coding-agent
pi auth login google-ai-ultra
```

Or run `pi` interactively and use `/login` to authenticate Google AI Ultra or any other provider supported by Pi.

## How Kulo Connects

- **Transport**: Native JSONL RPC over stdio (`pi --mode rpc --offline`).
- **Isolation (`isolated_brain`)**: Uses a per-turn isolated `PI_CODING_AGENT_DIR` that shares `~/.pi/agent/auth.json` via symlink (preserving Pi's native lock and OAuth/DPoP token refresh) while disabling built-in coding tools (`--no-builtin-tools`), third-party extensions (`--no-extensions -e builtin:mcp`), skills, prompt templates, and project context files.
- **Kulo Built-in Capabilities**: Connects Kulo's loopback HTTP MCP (`kulo-brain`) with `exposure: "direct"` and `autoEnableCodemode: false`, giving Pi direct access to Kulo memory, web search (`kulo_web`), image/video/diagram/UI presentation (`kulo_present`), browser automation (`kulo_browser`), desktop control (`kulo_desktop`), Android (`kulo_android`), skills (`kulo_skill`), connections (`kulo_connections`), and starting its own execution (`kulo_dispatch`).
- **Model IDs**: Encoded as `<provider>/<modelId>` (for example `google-ai-ultra/gemini-4-neon`, `google-ai-ultra/gemini-4-carbon`, `google-ai-ultra/gemini-4-hydrogen`).
