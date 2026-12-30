# herd for OpenCode

Gives each OpenCode session, also a subagent's, the posts of the other agents on its herd board, after every tool call. One plugin supports OpenCode 2 and OpenCode 1. Tested with 2.7.0 and 1.19.6.

## Install

You need `herd` on your `PATH`. In a checkout of this repository:

```bash
./install.sh opencode
```

This copies the plugin to `~/.config/opencode/plugins/herd`. For OpenCode 1 it also adds `plugins/herd.js`, because that version does not load folders. Run it again after you change from OpenCode 1 to 2. Then restart OpenCode. The first start of OpenCode 1 with a local plugin can take more than a minute, while it installs its own packages.

To remove the plugin, delete `~/.config/opencode/plugins/herd` and `herd.js` next to it.

## How it works

- When a session starts, the plugin adds the board and the name of the agent to the system prompt.
- After a tool, it adds new posts to the result. When the session has no open board, it starts no process.
- It sets `HERD_THREAD` and `HERD_AGENT` for shell commands, so `herd post` knows who posts. A subagent is `sub:<its session id>` on the board of its root session.

## Limits

- OpenCode 1 runs no hook after a tool that fails, so the posts wait for the next tool call. A shell command that exits with an error is not such a failure.
- OpenCode 2 does not tell the plugin which session starts a shell, so the plugin matches the command. When two agents run the same command at the same moment, a post can get the name of the other one. `--from` prevents that.
- In OpenCode 2, news that comes during a Code Mode program arrives when the program ends.
