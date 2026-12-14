---
name: agx-setup
description: Install and wire the bundled `tools/agx` Gemini Web Agent bridge into T3 Code (MCP server `agx mcp-serve` and optional OpenCode `/model` gateway). Use when the user asks to set up `agx`, connect Gemini Web (`gemini.google.com`), or enable `4 Carbon Deep Think` / `agx/*` models in T3 Code.
---

# Setup bundled `agx` for T3 Code

This fork bundles `agx` (MIT, originally from `xsser/agx`) under `tools/agx/`.

## 1. Install `agx`
Run from the repository root:
```bash
./tools/agx/install.sh
```
This installs the standalone executable to `~/.local/bin/agx` (or `$PREFIX/agx`). Verify with:
```bash
~/.local/bin/agx --help
```

## 2. Authenticate with Gemini Web
1. Check detected browser profiles first:
   ```bash
   ~/.local/bin/agx login --list-profiles
   ```
2. Try automatic local Chrome/Chromium cookie extraction:
   ```bash
   ~/.local/bin/agx login --chrome
   ```
   (Pass `--profile "<ProfileName>"` if multiple profiles exist.)
3. **If cookies are expired or the browser is remote/headless**:
   - Ask the user to log in to `https://gemini.google.com` in Chrome on the host machine and re-run `agx login --chrome`, **or**
   - Use T3 Code's `request_secret` (with `delivery: "file"`, `url: "https://gemini.google.com"`) to collect a `Cookie:` header / Cookie-Editor JSON / `Copy as cURL` from the user's browser and pass it to `agx login --file "$file"`, or let the user run `agx login --from-stdin` in a terminal. Never ask for cookies in plain chat.
4. Confirm login and available models:
   ```bash
   ~/.local/bin/agx status
   ~/.local/bin/agx models
   ```

## 3. Register `agx` as a T3 Code MCP server
Use T3 Code's `t3_mcp_server_update` tool (never edit `settings.json` directly):
- `name`: `"agx"`
- `server`:
  - `enabled`: `true`
  - `command`: absolute path to `~/.local/bin/agx` (e.g., `$(command -v agx || echo "$HOME/.local/bin/agx")`)
  - `args`: `["mcp-serve"]`

Inform the user that **new T3 Code threads** will see `agx_task_start`, `agx_task_status`, `agx_task_reply`, `agx_relay_chat`, `agx_conversations_list`, `agx_conversation_read`, `agx_mcp_model`, and `agx_auth_status`.

## 4. Optional: Expose `agx/*` in T3 Code's OpenCode model selector
Only when the user wants to pick `agx/gemini-4-carbon-max`, `agx/gemini-4-neon-xhigh`, etc. directly in the model dropdown:
1. Start the local gateway daemon:
   ```bash
   ~/.local/bin/agx gateway start --daemon
   ```
2. Connect OpenCode (`~/.config/opencode/opencode.json`):
   ```bash
   ~/.local/bin/agx connect opencode --write
   opencode models | grep agx
   ```
3. Tell the user to refresh/toggle **Settings → Providers → OpenCode** (or restart T3 Code) so the dropdown reloads the new `agx/*` models.
4. Rollback command if needed: `agx connect opencode --remove`.

## Notes for agents and users
- **Task mode (`remy`) vs `chat` mode**: `agx` defaults to `remy` (Gemini Web Agent cloud sandbox). When using OpenCode's local coding tools (`read`/`edit`/`bash`) via `agx gateway`, switch to `agx use --feature-mode chat` if Gemini Web's cloud sandbox tools conflict with OpenCode's local tools.
- **Safety gate**: When `agx_task_status` returns `needs_approval` (`154` confirmation card), always present the details to the user and get explicit consent before calling `agx_task_reply(user_confirmed=true)`.
- **Scope**: `agx` is text/code-only and does not support image generation (such as Nano Banana 3) or programmatic quota percentage queries (`https://gemini.google.com/usage`).
