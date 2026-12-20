# Devin (Hub Cloud Driver)

Connects directly from Kulo Hub to the Cognition Devin API (`/v1/sessions`) for asynchronous cloud software engineering. Requires no public IP.

- **Execution Plane**: `hub` (`envId: "hub"`). API key lives strictly in local Vault (`credentialRef`).
- **Capabilities**: Session dispatch, status/output polling, follow-up messages (`/message`), and session termination.
- **Privacy**: Enforces secret screening before outbound API calls.
