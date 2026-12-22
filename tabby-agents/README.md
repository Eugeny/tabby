# tabby-agents

Agent awareness for Tabby. Tracks Claude Code, Codex, Gemini CLI, OpenCode, Copilot CLI and Aider in every tab and split pane.

## Features

- **Tab logo and color** (both opt-in, Settings > Agents): the agent's logo with a status dot replaces the tab icon, and the tab color shows the most urgent state among its panes: blocked (red), done (green) or working (amber). Your own icons and colors come back when the agent exits or you turn the setting off. While they are off, the plugin never touches your tabs' icons or colors, nor Tabby's own tab icon setting.
- **Side panel** (toolbar robot button or Ctrl-Alt-P), docked next to the terminals in every tab layout:
  - agents grouped by repository and worktree, with their state, current or last activity, and the files their last turn changed
  - source control for the active terminal's repository and every agent's: staged and unstaged changes, stage/unstage, discard (asks first), commit (Ctrl+Enter; "Commit all" when nothing is staged), and a VS Code style sync button on each repository (pull, then push, with incoming ↓ and outgoing ↑ counts; Publish for a branch without an upstream). It can also sync after each commit (Settings > Agents > Sync after commit, off by default) and fetches every 3 minutes so the counts stay current
- **Diff view**: click a file for its diff with old/new line numbers and colored added/removed lines.
- **Per-turn changes**: each turn's changes are measured with a snapshot of the working tree on a temporary copy of the index. Your real index is never touched.
- **Hotkeys**: Ctrl-Alt-A jumps to the next agent that needs you (blocked first, then oldest), Ctrl-Alt-L searches agents (and sends one prompt to all idle agents).
- **Settings → Agents**: display toggles, per-agent switches, Claude Code hook install/remove, custom review command.
- **CLI**: `tabby-agent list | get | prompt [--wait] | wait | focus | report` from a local Tabby pane, for that pane's own agent.

## Detection

| Source | How |
|---|---|
| Hooks (Claude Code) | Prompts, tool calls, questions, interrupts, errors and background subagents are reported over the window's socket and tracked per turn |
| Title | The spinner agents put in their title. With hooks it fills in what they don't report: no hook fires when you approve a tool, but the spinner resumes at once. Without hooks it decides between working and idle (works over SSH) |
| `notify` (Codex) | Reports finished turns |
| Process | Child processes of local shells, at most every 4s, while the pane prints output or an agent is attached |
| Screen | Lines around the cursor matched against per-agent patterns (works over SSH), at most 2 scans/s |

A finished agent shows as done until you focus its pane; in a split, only the focused pane counts as seen.

Claude Code is tested live, and its states against recorded sessions (`test/fixtures`). The other agents rely on process and screen patterns that still need testing against their current versions.

## Claude Code hooks

Settings → Agents → Claude Code → **Install**. This adds hook entries to `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR`) and keeps a backup next to it. Restart running Claude Code sessions afterwards. When a new version of the plugin uses more events, or the plugin has moved, the page offers an **Update**. The hooks run `node`, which must be on `PATH`.

Without hooks everything still works from the title and screen, but questions with an unusual layout can be missed.

## Notifications

The plugin sends none of its own: Tabby shows the notifications programs ask for (OSC 9, 777 and 99), and clicking one jumps to its pane. Claude Code doesn't recognise Tabby, so tell it which kind to send in `~/.claude/settings.json`:

```json
{ "preferredNotifChannel": "iterm2" }
```

Claude Code sends one about 6 seconds after it asks something and about 60 seconds after it finishes, unless you typed in between.

## Codex

```toml
# ~/.codex/config.toml
notify = ["node", "<plugin>/bin/tabby-agent.js", "hook", "codex"]
```

## CLI

Tabby adds the CLI to the end of `PATH` in every local tab opened after the plugin loaded, so it never shadows your own commands:

```sh
tabby-agent list
tabby-agent prompt self "run the tests" --wait
tabby-agent wait self --until idle --timeout 600000
```

A pane can only address itself: another pane's id answers `no such pane`.

## Security

- Every Tabby window listens on its own socket: a named pipe on Windows, a Unix socket with owner-only permissions elsewhere. The name includes random characters, so another process can't create it first.
- Every local shell gets its own random token (`TABBY_AGENT_TOKEN`), compared in constant time. A token only works for the pane it was issued to, and only while that pane is open, so one pane can't list, read or type into another.
- SSH, serial and telnet tabs have no token or pane id and can't be reached over the socket at all. Except for `report`, which is how an agent attaches, requests need a running agent in the pane.
- Requests over 1 MB, or not sent within 10 s, are dropped.
- Git runs without a shell and file paths are passed after `--`. Background reads use `--no-optional-locks`, so they never block your own git commands or an agent's.

## Performance

- Source control updates from a file watcher, 300 ms after a burst of changes settles. A safety check (default 30 s, Settings > Agents, 0 turns it off) catches what watchers can miss, such as network drives and WSL paths, and runs only while Tabby has focus.
- Screen scans are throttled per pane, and process checks run only while needed.
- Measured on Windows: under 1.5% of the renderer's main thread with the panel open.

## Development

```sh
yarn install --ignore-scripts   # in the repo root, app/, tabby-core, tabby-terminal, tabby-local, tabby-settings
cd tabby-agents
../node_modules/.bin/webpack    # build
npm test                        # unit and integration tests (needs git on PATH)
```

The tests also run as part of the repo's `npm run test:unit`. They cover state transitions, screen reading, git parsing and operations on a real repository, the watcher, socket authentication and the CLI, and pass on Windows and Linux.

Install by copying `package.json`, `dist` and `bin` to `%APPDATA%/tabby/plugins/node_modules/tabby-agents` (`~/.config/tabby/plugins/node_modules/` on Linux, `~/Library/Application Support/tabby/plugins/node_modules/` on macOS).

### Layout

| File | Role |
|---|---|
| `tracker.ts` | Detection, tab decoration, RPC handling |
| `turn.ts` | A turn's state from hook events and the title (pure, unit tested) |
| `state.ts` | State transitions and screen reading (pure, unit tested) |
| `server.ts` | Authenticated socket server, shell environment |
| `git.ts` | Git commands and output parsing |
| `watch.ts` | Debounced repository watcher |
| `diff.ts`, `files.ts` | Diff parsing, shared file-list helpers |
| `ui.ts`, `panel.ts`, `scm.ts`, `changes.ts` | Shared actions, side panel, source control, diff tab |
| `settings.ts`, `hooks.ts` | Settings page, Claude Code hook install |
| `bin/tabby-agent.js` | CLI and hook entry point (`tabby-agent`, `tabby-agent.cmd` launchers) |
