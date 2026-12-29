---
name: token-usage
description: >-
  Inspect and report real-time Token usage (total, uncached input, cache read,
  output, cache hit rate, 5-minute prompt cache TTL status), current Context
  Window occupancy with breakdown (system prompt, tool defs, messages, tool
  outputs), and major cache-miss events for the current or recent Antigravity
  conversations. Use when the user invokes /token-usage or asks to check token
  consumption, cache hit rate, or context window usage.
---

# Token Usage Inspector (`token-usage`)

Run the bundled zero-dependency Node.js script [inspect-usage.js](./scripts/inspect-usage.js)
to read the local `transcript.jsonl` of the current conversation (resolved automatically
via `$ANTIGRAVITY_CONVERSATION_ID`) and display a concise, structured report.

## Usage

Resolve `scripts/inspect-usage.js` relative to this skill directory (typically
`~/.gemini/config/skills/token-usage/scripts/inspect-usage.js`):

1. **Current conversation** (default):
   - macOS / Linux:
     ```bash
     node ~/.gemini/config/skills/token-usage/scripts/inspect-usage.js
     ```
   - Windows (PowerShell):
     ```powershell
     node "$env:USERPROFILE\.gemini\config\skills\token-usage\scripts\inspect-usage.js"
     ```

2. **Recent N conversations comparison** (when the user asks about recent sessions):
   ```bash
   node ~/.gemini/config/skills/token-usage/scripts/inspect-usage.js --recent 5
   ```

3. **Specific conversation ID or raw JSON**:
   ```bash
   node ~/.gemini/config/skills/token-usage/scripts/inspect-usage.js <conversation-id> [--json]
   ```

## Presenting the Result

- Present the script's Markdown summary directly and concisely without bloating the response.
- Report only the exact values printed by `inspect-usage.js`; do not fabricate or estimate extra numbers.
- When context occupancy exceeds 35% or repeated full cache misses are detected, include a brief actionable note (avoid mid-session model switches; consider `/compact` or starting a new conversation after wrapping up a phase).
