# A2A Agent (Hub Cloud Driver)

Connects Kulo Hub to any standard Agent2Agent (A2A) compliant remote agent via `/.well-known/agent-card.json` discovery and JSON-RPC (`tasks/send`, `tasks/get`, `tasks/cancel`).

- **Execution Plane**: `hub` (`envId: "hub"`). Configure `endpointUrl` (HTTPS) and optional Vault `credentialRef` for Bearer/API-Key authentication.
- **Capabilities**: Dynamic AgentCard capability discovery, asynchronous task lifecycle polling, artifact retrieval, and task cancellation.
- **Privacy**: Blocks SSRF to private networks by default and pins credentials strictly to the configured endpoint origin.
