# Security Policy

## Supported Versions

Security fixes are applied to the latest published release and the `main` branch.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities in public GitHub issues.

Instead, report them privately via either channel:

1. **GitHub Security Advisories** (preferred): [Report a vulnerability](https://github.com/moonoops/Kulo/security/advisories/new)
2. **Email**: `contact@kulo.dev`

Include as much detail as possible—affected package or platform, reproduction steps, impact assessment, and any suggested mitigation. We aim to acknowledge reports promptly and coordinate disclosure once a fix is ready.

## Security & Privacy Model Summary

- **Self-Hosted Data & Keys**: Conversations, memory indexes, and stored credentials live on your own Hub. Local SQLCipher database encryption and encrypted backups with a separate recovery key are supported on desktop/host installations.
- **Scoped Execution & Isolation**: Execution environments (`@kulo/env`) support OS sandboxes (macOS Seatbelt, Linux Bubblewrap, Windows restricted isolation), staged workspaces for diff review before merge, and explicit user confirmation for high-risk actions.
- **Credential Boundaries**: Stored provider API keys are origin-pinned and never forwarded to a modified `baseUrl`; sensitive environment variables and credentials are stripped from external agent processes and logs.
- **Opt-In, Zero-Payload Edge Services**: Official `kulo.dev` services (`@kulo/p2p-signal`, `@kulo/push-relay`, `@kulo/bridge-relay`) are disabled by default, open-sourced under Apache-2.0 for full self-hosting, and designed not to store plaintext conversation payloads. See [Official Services & Privacy](https://kulo.dev/en/docs/official-services-privacy/) for full details.
