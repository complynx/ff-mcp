# Agent rules

Goal: set up local ff-mcp from repo. Full runbook: [docs/agent-setup.md](docs/agent-setup.md).
User guide: [docs/user-setup.md](docs/user-setup.md).

## Hard limits

- Need explicit user profile choice. Never guess profile.
- Ask before system-software install, GUI launch, shell-startup edit, or client-config edit outside repo.
- Firefox confirmation stays. Never sideload into profile or auto-grant capability.
- Never bind MCP outside loopback. Tab grants belong to one MCP session or access context.
  Persistent rules apply to all clients.
- Do not run `ff-mcp serve`. Firefox starts native host.

## Setup

1. Check OS, Firefox 150+, Python 3.14, `uv`.
2. On Windows, follow [Windows installation](docs/user-setup.md#windows-installation-and-repair):
   use explicit `UV_TOOL_DIR` and `UV_TOOL_BIN_DIR` outside AppData. Register the host from an
   ordinary PowerShell opened outside Codex. Other platforms: `uv tool install --force .`.
3. If command missing: run `uv tool dir --bin`; use absolute binary. Ask before `uv tool update-shell`.
4. Run `ff-mcp profiles --json`.
5. Show profiles. Ask user for exact path.
6. Ask before Firefox launch.
7. Run:

   ```sh
   ff-mcp setup --profile "/exact/profile/path" --install-addon --json
   ```

8. User confirms Firefox install. Extension listens automatically while enabled.
9. Snap/Flatpak may show portal prompt. User approves.
10. Run `ff-mcp connection` for the local URL; no token is needed.
11. Configure chosen client from runbook. Ask before external config write.
12. Verify tool list, `browser_tabs`, approved `READ`, then `browser_revoke`.

No profile found: user opens `about:profiles`, copies **Root Directory**, gives exact path.

Launch fails: run `--download-addon`; give XPI path. User installs through `about:addons` → gear →
**Install Add-on From File…**.

## Checks

```sh
UV_CACHE_DIR=/tmp/ff-mcp-uv-cache uv sync --locked --group dev
UV_CACHE_DIR=/tmp/ff-mcp-uv-cache uv run ruff check .
UV_CACHE_DIR=/tmp/ff-mcp-uv-cache uv run ruff format --check .
UV_CACHE_DIR=/tmp/ff-mcp-uv-cache uv run pytest -q
node --test tests/background.test.js tests/content.test.js tests/policy.test.js tests/rule-model.test.js tests/popup.test.js tests/waits.test.js
```

Preserve Firefox capability boundary. Setup convenience must not weaken consent, session isolation, or
loopback binding.

## Windows repair

- Packaged Codex processes can see redirected AppData files that Firefox cannot see. A successful
  install, registry query, or `Test-Path` inside Codex does not prove Firefox can load the host.
- WSL can inspect the real files under `/mnt/c`; Windows executables launched through WSL may still
  inherit the packaged environment. Do not treat that launch as an escape from redirection.
  A `cmd /c powershell` wrapper also retained redirected AppData in the verified setup.
- `No such native application io.github.ff_mcp`: verify the registry's manifest path, the actual
  manifest file, and its executable path from ordinary PowerShell outside Codex.
- `uv trampoline failed to canonicalize script path`: repair the tool installation first. Its
  launcher can point at a missing runtime in ordinary AppData while the files exist only in LocalCache.
- Repairing only the native registration uses `install-native --executable` with an explicit path;
  it does not select or modify a Firefox profile. Do not reinstall a current add-on for this repair.
- Honor existing repair authorization; ask for missing permission only. Do not launch the server
  manually. Verify the loopback listener, MCP initialization, tool listing, and `browser_tabs`.
  Report page-access validation separately; it still requires the applicable Firefox grant.
