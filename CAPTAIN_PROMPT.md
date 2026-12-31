# Tell your Captain to use herd

1. Install the plugin: [capy.ai/settings/mcp?github=https://github.com/Karavil/herd](https://capy.ai/settings/mcp?github=https://github.com/Karavil/herd)
2. Start a new thread and paste this to your Captain, or to any agent that can open a pull request:

````text
Add the section below to our repo's AGENTS.md and open a pull request. Keep the commands as they are.

## Swarms share a herd board

When 3 or more agents write in parallel, or siblings hand work to each other, they work on one herd board. This also holds when they edit only scratch files and nothing in the repo. Sibling subagents cannot reach each other with message_agent, so never tell them to.

- Open: the parent runs `herd init --existing` before it starts the others. It prints the board's directory, <board> below. Give each writer that path, its own name and the names of the siblings it works with. It works on separate machines too.
- Names: the parent is `parent` and a subagent is `sub:<path>`, such as `sub:2.1`. A hook tells each agent its name when it joins. If `herd post` refuses because several agents share the machine, add `--from` with that name, and never a made-up one.
- Claim: each writer starts with `herd post <board> --files src/auth,src/login.ts "taking login"`. `herd status <board>` shows who holds which files, where claims overlap, and what each agent has seen.
- Talk sideways: post a finding, a warning or a finished part when it happens, not at the end. Posts from others arrive by themselves after a tool call, so never poll. Use `--to sub:1` to hand off work or ask one agent.
- Ship: save a patch in <board>/patches/ and post it with `--kind patch`. Post `--kind done` when your part is finished.
- Review blind: `herd mute <board> sub:5` keeps a reviewer from hearing the writers. It can still post `--kind warn --to parent`.
- Wake the parent: run `herd watch <board> --once --for parent --kind patch,warn,done` in the background and wait for the first thing to finish, wait(return_when: "any"), never for all of it.
- Finish: the parent runs `herd close <board>`.
- Never post secrets or personal data. Post a path or an ID instead.
````

To try herd before changing AGENTS.md, paste this instead:

```text
Split this into parallel subagents that share a herd board: run `herd init --existing` before you start them, give each one the path that it prints, have each one claim its --files, and let them hand off work to each other with --to.
```
