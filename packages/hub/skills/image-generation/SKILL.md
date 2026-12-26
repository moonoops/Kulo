---
name: image-generation
description: Generate or edit images and supported GIFs with Kulo's configured image capabilities. Check reference images, job status, and delivery.
metadata:
  kulo-audiences: chat,worker
---

# Image Generation

Use only tools available in this conversation. For built-in generation, check `kulo_media_capabilities` before calling `kulo_generate_image`. When only `kulo_present` is available, use `action="generate_image"` and only the fields it supports. Honor explicit model selections. If no image tool is available, report the limitation and return the request to the coordinator.

- **Prompts and edits.** Preserve detailed user prompts. Specify subject, purpose, composition, style, and constraints. For edits, identify what changes and what stays fixed. Use reference images only through supported fields with authorized asset IDs. A file name alone provides no visual evidence. Request animation only when supported and verify the delivered format.
- **Generation and recovery.** Generate only on an explicit request or within authorized task scope. Reuse the same `operation_id` for the same intent. After a reconnect, check the original job with `kulo_media_job(action="get", job_id=...)` or `kulo_present(action="media_status", job_id=...)` as available. Never switch billing sources or resubmit an uncertain operation. Report pending status without polling.
- **Delivery.** Direct chat publishes finished assets automatically. Wait for the background update and avoid duplicate delivery. In a task, reuse the supplied attachment copies and report staged asset IDs using the available reporting tool (`kulo_report` for built-in execution or `kulo_task_report` for external execution) or a direct answer. Only write a requested copy within a writable, authorized directory. Verify the file before claiming it was saved and obtain explicit permission before replacing an existing file.
