# Perplexity Async (Hub Cloud Driver)

Connects directly from Kulo Hub to the Perplexity Async API (`/async/chat/completions`, default model `sonar-deep-research`). Requires no public IP.

- **Execution Plane**: `hub` (`envId: "hub"`). API key is stored only in Kulo's local encrypted Vault (`credentialRef`).
- **Capabilities**: Asynchronous deep web research with structured citation synthesis.
- **Privacy**: Screens prompts for secrets before dispatch; never stores raw API keys in bindings.
