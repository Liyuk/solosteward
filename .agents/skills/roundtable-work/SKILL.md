---
name: roundtable-work
description: Compatibility pointer to the `solosteward` skill. Use `solosteward` for SoloSteward setup, 1:1 session/supervisor scoping, playbooks, and CLI/MCP reference.
metadata:
  version: "0.3.0"
---

# Roundtable Work (Compatibility Pointer)

`roundtable-work` has been superseded by the **`solosteward`** skill (`.agents/skills/solosteward/SKILL.md`).

Use the `solosteward` skill for:

- The 1:1 role boundary between the interactive agent session and the background supervisor
- Default workspace-to-supervisor scoping (`solosteward supervisor list --json`)
- The 4 standard playbooks (onboarding, steering/queuing, inspecting/messaging, triaging stalls)
- The v0.4 `solosteward` (alias `steward`) CLI and `solosteward mcp` reference

Legacy `roundtable` commands remain aliased to `solosteward` for backward compatibility (for example `roundtable status`, `roundtable doctor`, and `roundtable supervisor list --json`). If `solosteward` / `roundtable` is not on `PATH`, say so and stop; do not reimplement its behavior.
