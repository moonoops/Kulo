# Manus (Hub Cloud Driver)

Connects directly from Kulo Hub to the Manus Task API (`/v2/task.create`, `/v2/task.detail`). Works zero-config via outbound polling and automatically upgrades to signed webhook delivery when Personal Bridge public ingress is active.

- **Execution Plane**: `hub` (`envId: "hub"`). API key lives strictly in local Vault (`credentialRef`).
- **Capabilities**: Long-running autonomous web/research tasks, multi-turn follow-up messages, and downloadable artifact outputs.
- **Privacy**: Enforces `public_safe` / `private_direct` secret screening prior to submission.
