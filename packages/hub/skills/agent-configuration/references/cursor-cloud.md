# Cursor Cloud Agents (Hub Cloud Driver)

Connects directly from Kulo Hub to the Cursor Cloud / Background Agents API (`/v0/agents`). Works out of the box with polling and optionally accepts signed webhooks when public ingress is enabled.

- **Execution Plane**: `hub` (`envId: "hub"`). API key lives exclusively in Kulo's local Vault (`credentialRef`).
- **Capabilities**: Asynchronous cloud repository engineering, follow-up instructions (`/followup`), PR URL reporting, and cancellation.
- **Privacy**: Enforces origin-pinned credential delivery and secret screening.
