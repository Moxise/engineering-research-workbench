---
name: engineering-research-workbench
description: Use the Engineering Research Workbench MCP to search, read, create, update, or organize project knowledge, workflows, canvas data, tasks, and literature exports. Trigger when working with this project's knowledge base or when the user asks to use the Engineering Research Workbench.
---

# Engineering Research Workbench

Use the configured `engineering-research-workbench` MCP server. Do not edit files under `Workspace/` directly.

## Before changes

- Read `kb_constraints` for `storage` and `naming` before creating or changing knowledge entries.
- Search existing entries with `kb_search` or `kb_list_entries` before creating a new one.
- Confirm project identifiers with `ws_list_projects`; do not guess project names.
- Use `kb_create_entry`, `kb_update_entry`, `kb_rename_entry`, and `kb_delete_entry` for knowledge entry changes.

## Canvas changes

- Read `ws_agent_guideline` before editing an engineering canvas.
- Read the current canvas and its revision with `ws_get_project_flow`.
- Preserve nodes and edges outside the requested change, save with `ws_save_project_flow`, then read back to verify.

## Access boundaries

- Treat `Workspace/` Markdown and frontmatter as authoritative; SQLite indexes are derived data.
- External MCP write operations and canvas saves are governed by the workbench's external access setting.
- Do not bypass MCP tools by writing knowledge frontmatter or workspace data directly.
