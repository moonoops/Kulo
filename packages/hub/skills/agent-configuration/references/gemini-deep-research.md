# Gemini Deep Research (Hub Cloud Driver)

Connects directly from Kulo Hub to Google Gemini Interactions API (`v1beta/interactions` with `background: true`). Requires no public IP or inbound webhook.

- **Execution Plane**: `hub` (`envId: "hub"`). Reuses saved Google AI / Gemini API credentials in Kulo or an explicit Vault `credentialRef`.
- **Capabilities**: Async deep research polling, citation report synthesis, and cancellation.
- **Privacy**: Honors `privacyTier` (`public_safe` / `private_direct`) and blocks secret leakage before outbound API calls.
