# Google Jules (Hub Cloud Driver)

Connects directly from Kulo Hub to the Google Jules API (`v1alpha/sessions`) for asynchronous repository coding tasks. Requires no public IP.

- **Execution Plane**: `hub` (`envId: "hub"`). Stores the `x-goog-api-key` exclusively in Kulo's local encrypted Vault (`credentialRef`).
- **Capabilities**: Session creation, activity polling, plan approval / follow-up steering (`sendMessage` / `approvePlan`), and PR deliverable reporting.
- **Privacy**: Blocks secret values from prompts and respects repository / source binding configuration.
