# Claude Managed Agents (Hub Cloud Driver)

Connects directly from Kulo Hub to the Anthropic Managed Agents Sessions API (`/v1/sessions` and `/events`). Requires no public IP.

- **Execution Plane**: `hub` (`envId: "hub"`). Reuses Anthropic API credentials or an explicit Vault `credentialRef`, with `agentRef` identifying the target Managed Agent ID.
- **Capabilities**: Asynchronous managed container execution, event stream polling, follow-up user messages, and session cancellation.
- **Privacy**: Enforces Kulo secret redaction and Vault origin isolation.
