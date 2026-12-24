---
name: agent-configuration
description: Connect a model source on an authorized computer from the active Agent settings page.
metadata:
  kulo-audiences: settings
---

# External client connections

Use `kulo_agent_configuration_scan` to identify installed clients on online computers. Show the device and client names and distinguish existing connections. Confirm which connection the user wants. Run a live roundtrip only with explicit consent because it may use quota.

Call `kulo_agent_configuration_connect` with the chosen client_kind, env_id and run_test. Protocol-only checks leave the connection unverified. If login is missing, ask the user to sign in through the native client. Never request credentials, install software or invent a device or account.

A connection provides a model source. The user chooses it in a member’s settings. Do not create roles, override a member’s model, assign tasks or set automatic dispatch rules during connection setup. For renaming, removal or re-verification, open the corresponding connection in Models and subscriptions.
