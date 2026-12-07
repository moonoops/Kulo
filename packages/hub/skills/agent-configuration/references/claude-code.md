# Claude Code Local Integration

Verified: 2026-12-07. Connects via the official Claude Agent SDK (`0.3.337`) and compatible native CLI (`>= 2.1.326` required when MCP servers are attached).

- Uses the SDK-compatible CLI on the bound device; native sign-in is completed by the user (`claude auth login`; `claude auth status --json` checks public status without reading or copying credential files).
- Preserves native accounts, settings, file/Bash tools, MCP, plugins, hooks, network, permissions, and internal Agent/Task subagents—Kulo manages explicit `cwd`, task brief, and owned native session IDs (`resume`) without hijacking unrelated recent sessions.
- Empty/`auto` model and `thinking_level` use native defaults (never Kulo's Pi catalog). `allow_subagents` governs Hub collaboration only; `probe` sends no generation prompt, and `verify` requires explicit user consent.

Official SDK: https://code.claude.com/docs/en/agent-sdk/overview
Permissions: https://code.claude.com/docs/en/agent-sdk/permissions
