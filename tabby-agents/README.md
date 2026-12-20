# tabby-agents

Agent awareness for Tabby. Tracks Claude Code, Codex, Gemini CLI, OpenCode, Copilot CLI and Aider in every tab and split pane.

- **Tab logo and color**: the agent's logo replaces the tab icon. The tab color shows the most urgent state among its panes: blocked (red), done (green) or working (amber). Your own icon and color come back when the agent exits.
- **Notifications** when an agent needs input or finishes while you're looking elsewhere. Click one to jump to the pane.
- **Ctrl-Alt-A** jumps to the next agent that needs you (blocked first, then oldest).
- **Toolbar menu**: every agent with its state, a prompt broadcast to all idle agents, and Claude Code hook install.
- **CLI / API** for orchestrating agents from any Tabby pane: `tabby-agent list | get | prompt [--wait] | wait | focus | report`.

## Detection

| Source | How |
|---|---|
| Hooks (Claude Code) | Every transition is reported over a per-window socket. Screen heuristics are skipped. |
| Process | Child processes of local shells, probed at most every 4s, and only while the pane prints output |
| Title / screen | The last 15 lines are matched against per-agent patterns (works over SSH), throttled to 2 scans/s |

Each local shell gets `TABBY_AGENT_PANE` and `TABBY_AGENT_SOCK`, so hooks reach the exact pane.

## Codex

```toml
# ~/.codex/config.toml
notify = ["node", "<plugin>/bin/tabby-agent.js", "hook", "codex"]
```

## Build

```sh
yarn install --ignore-scripts   # in the repo root, app/, tabby-core, tabby-terminal, tabby-local
cd tabby-agents && ../node_modules/.bin/webpack
```

Install by copying `package.json`, `dist` and `bin` to `%APPDATA%/tabby/plugins/node_modules/tabby-agents`.
