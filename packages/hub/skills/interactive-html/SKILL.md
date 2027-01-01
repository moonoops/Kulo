---
name: interactive-html
description: Create self-contained interactive HTML files for Kulo's offline preview.
metadata:
  kulo-audiences: chat, worker
---

# Offline HTML

Follow the latest request. For source only, answer inline unless a file is requested. If execution is prohibited, do not run the page or tests.

## Chat

If the work needs execution and you lack the tools, use `kulo_dispatch` with `{}` for the original request. Add only missing context and authorized input IDs. Keep source out of dispatch fields. End the turn on `background_running`.

Match the result to the request. Send requested originals once by `asset_id` and clear name via the available `kulo_present(action="publish_asset")` or `kulo_publish_asset`. Confirm the matching `published` receipt.

## Execution

Bundle styles, scripts and data in one offline `.html`. Optional design and testing guidance is in `references/build.md` via `kulo_skill(action="read", id="interactive-html", resource="references/build.md")` or `kulo_skill_read` with the same id and resource.

Stage new files once in `files` via the available `kulo_task_report` or `kulo_report`. Accepted originals are already staged. Return findings and gaps. Leave publication to chat.
