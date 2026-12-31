// Runs what the adapters ship against a real herd binary, and install.sh against a release on localhost.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { describe, test } from "node:test";
import plugin from "../adapters/opencode/src/index.ts";
import { BINARY, RELEASE, REPO, herd, makeHome, run, runWhileServing, startRelease } from "./support.mjs";

const readText = (path) => readFileSync(join(REPO, path), "utf8");
const readJson = (path) => JSON.parse(readText(path));
const HOOKS = { "claude-code": ["SessionStart", "SubagentStart", "PostToolUse", "PostToolUseFailure"], codex: ["SessionStart", "SubagentStart", "PostToolUse"] };

/** Starts the hook that the adapter declares for an event, as the agent does. */
function runHook(adapter, env, event) {
  const [{ matcher, hooks }] = readJson("adapters/" + adapter + "/hooks/hooks.json").hooks[event.hook_event_name];
  assert.equal(matcher, undefined, "the hook runs for every tool");
  assert.equal(hooks.length, 1);
  return run("/bin/sh", ["-c", hooks[0].command], { env, input: JSON.stringify(event) });
}

test("every manifest says herd 0.1.3", () => {
  for (const file of ["adapters/claude-code/.claude-plugin/plugin.json", "adapters/codex/plugin.json"]) {
    const { name, version } = readJson(file);
    assert.deepEqual([name, version], ["herd", "0.1.3"], file);
  }
  assert.equal(readJson("adapters/opencode/package.json").version, "0.1.3");
  assert.match(readText("install.sh"), /^version=0\.1\.3$/m);
  assert.equal(run(BINARY, ["--version"]).stdout, "herd 0.1.3\n");
});

test("each marketplace points at its adapter", () => {
  const [claude] = readJson(".claude-plugin/marketplace.json").plugins;
  const [codex] = readJson(".agents/plugins/marketplace.json").plugins;
  assert.ok(existsSync(join(REPO, claude.source, ".claude-plugin/plugin.json")));
  assert.ok(existsSync(join(REPO, codex.source.path, "plugin.json")));
  assert.ok(existsSync(join(REPO, codex.source.path, readJson("adapters/codex/plugin.json").extensions["com.openai"].hooks)));
});

for (const [adapter, events] of Object.entries(HOOKS)) {
  describe(adapter, () => {
    const makeEvent = (hook_event_name, agent_id) => ({ session_id: "root-1", cwd: "/tmp", hook_event_name, ...(agent_id && { agent_id, agent_type: "general" }), ...(hook_event_name.startsWith("PostToolUse") && { tool_name: "Bash", tool_input: { command: "ls" }, tool_response: "a" }) });

    test("a parent and two subagents each get the posts for them, once", () => {
      const { env } = makeHome();
      const getContext = (name, agent) => {
        const { status, stdout, stderr } = runHook(adapter, env, makeEvent(name, agent));
        assert.deepEqual([status, stderr], [0, ""]);
        if (stdout === "") return "";
        const { hookEventName, additionalContext } = JSON.parse(stdout).hookSpecificOutput;
        assert.equal(hookEventName, name);
        return additionalContext;
      };
      assert.equal(getContext("SessionStart"), "", "there is no board yet");
      const board = herd({ ...env, HERD_THREAD: "root-1" }, "init", "work");
      assert.match(getContext("SubagentStart", "one"), /^Herd board: .* You are sub:one on it\./);
      assert.match(getContext("SubagentStart", "two"), /^Herd board: .* You are sub:two on it\./);
      const welcome = getContext("PostToolUse");
      assert.match(welcome, /You are parent on it\. .* yours is root-1\.\n$/);
      assert.doesNotMatch(welcome, /message_agent/, "only Capy has it");

      herd(env, "post", board, "for all", "--from", "parent");
      herd(env, "post", board, "for one", "--from", "sub:two", "--to", "sub:one");
      const one = getContext("PostToolUse", "one");
      assert.match(one, /parent finding: for all/);
      assert.match(one, /\[DIRECT -> sub:one\] .* sub:two finding: for one/);
      const last = events.at(-1);
      const two = getContext(last, "two");
      assert.match(two, /for all/);
      assert.doesNotMatch(two, /for one/);
      for (const agent of [undefined, "one", "two"]) assert.equal(getContext("PostToolUse", agent), "");
    });

    test("the result of a tool can be longer than a post", () => {
      const { env } = makeHome();
      const board = herd({ ...env, HERD_THREAD: "root-1" }, "init", "work");
      herd(env, "post", board, "hello", "--from", "sub:one");
      const { status, stdout, stderr } = runHook(adapter, env, { ...makeEvent("PostToolUse"), tool_response: "x".repeat(5_000_000) });
      assert.deepEqual([status, stderr], [0, ""]);
      assert.match(stdout, /sub:one finding: hello/);
    });

    test("without herd on PATH, every hook is silent", () => {
      const { home } = makeHome();
      for (const name of events) {
        assert.deepEqual(runHook(adapter, { HOME: home, PATH: "/usr/bin:/bin" }, makeEvent(name)), { status: 0, stdout: "", stderr: "" });
      }
    });

    test("when herd fails, the status is 1, because 2 would block the agent", () => {
      const { bin, env } = makeHome();
      writeFileSync(join(bin, "herd"), "#!/bin/sh\ncat >/dev/null\nexit 2\n");
      for (const name of events) assert.equal(runHook(adapter, env, makeEvent(name)).status, 1);
    });
  });
}

describe("OpenCode plugin", () => {
  const PARENTS = { ses_root: undefined, ses_child: "ses_root", ses_grandchild: "ses_child" };

  /** A home whose herd also writes its arguments to a file. The plugin reads its environment from this process. */
  function useHome(context) {
    const { home, bin, env } = makeHome();
    const saved = { ...process.env };
    context.after(() => {
      for (const name of ["HOME", "PATH", "HERD_DIR"]) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    });
    const calls = join(home, "calls");
    writeFileSync(calls, "");
    writeFileSync(join(bin, "herd"), '#!/bin/sh\necho "$*" >>"' + calls + '"\nexec "' + BINARY + '" "$@"\n');
    delete process.env.HERD_DIR;
    Object.assign(process.env, { HOME: home, PATH: bin + delimiter + process.env.PATH });
    return { env, bin, countCalls: () => readFileSync(calls, "utf8").split("\n").length - 1 };
  }

  async function startV2() {
    const hooks = {};
    const domain = (name) => ({ hook: async (event, callback) => void (hooks[name + "." + event] = callback) });
    await plugin.setup({ session: { ...domain("session"), get: async ({ sessionID }) => getSession(sessionID) }, shell: domain("shell"), tool: domain("tool") });
    let calls = 0;
    return {
      hooks,
      async getSystem(sessionID) {
        const system = [];
        await hooks["session.context"]({ sessionID, system });
        return system.map(({ text }) => text).join("");
      },
      async runTool(sessionID, outcome = { status: "completed", result: { content: "out" } }, call = {}) {
        const event = { tool: "read", id: "call_" + ++calls, sessionID, codemode: false, input: {}, ...call, ...outcome };
        await hooks["tool.execute.after"](event);
        return event;
      },
      async getShellEnvironment(sessionID, command) {
        await hooks["tool.execute.before"]({ tool: "shell", id: "call_" + ++calls, sessionID, codemode: false, input: { command } });
        const event = { command, env: {} };
        await hooks["shell.create.before"](event);
        return event.env;
      },
    };
  }

  async function startV1() {
    const hooks = await plugin.server({ client: { session: { get: async ({ path }) => ({ data: getSession(path.id) }) } } });
    return {
      async getSystem(sessionID) {
        const output = { system: [] };
        await hooks["experimental.chat.system.transform"]({ sessionID }, output);
        return output.system.join("");
      },
      async runTool(sessionID, output = { output: "out" }) {
        await hooks["tool.execute.after"]({ tool: "read", sessionID }, output);
        return output;
      },
      async getShellEnvironment(sessionID) {
        const output = { env: {} };
        await hooks["shell.env"]({ sessionID }, output);
        return output.env;
      },
    };
  }

  function getSession(id) {
    if (!(id in PARENTS)) throw new Error("no session " + id);
    return { id, parentID: PARENTS[id] };
  }

  for (const [version, start] of [["2", startV2], ["1", startV1]]) {
    test("OpenCode " + version + ": posts reach the sessions of a tree, once", async (context) => {
      const { env } = useHome(context);
      const host = await start();
      assert.equal(await host.getSystem("ses_root"), "");
      const board = herd({ ...env, ...(await host.getShellEnvironment("ses_root", "herd init")) }, "init", "work");
      const greeting = await host.getSystem("ses_grandchild");
      assert.match(greeting, /You are sub:ses_grandchild on it\./);
      assert.equal(await host.getSystem("ses_grandchild"), greeting, "the system prompt does not change");
      await host.runTool("ses_root");

      herd({ ...env, ...(await host.getShellEnvironment("ses_grandchild", "herd post")) }, "post", board, "found it");
      assert.match(JSON.stringify(await host.runTool("ses_root")), /out.*sub:ses_grandchild finding: found it/);
      assert.doesNotMatch(JSON.stringify(await host.runTool("ses_root")), /found it/);
      assert.doesNotMatch(JSON.stringify(await host.runTool("ses_grandchild")), /found it/);
    });

    test("OpenCode " + version + ": posts arrive from a board on Capy Drive", async (context) => {
      const { env } = useHome(context);
      const drive = join(env.HOME, ".capy/drive/org-a");
      mkdirSync(drive, { recursive: true });
      const host = await start();
      const board = herd({ ...env, HERD_THREAD: "ses_root" }, "init", "work");
      assert.equal(dirname(board), join(drive, ".herd/runs"));
      await host.runTool("ses_root");
      herd(env, "post", board, "found it", "--from", "sub:x");
      assert.match(JSON.stringify(await host.runTool("ses_root")), /sub:x finding: found it/);
    });

    test("OpenCode " + version + ": a shell gets the root thread and the names of its agent", async (context) => {
      useHome(context);
      const host = await start();
      assert.deepEqual(await host.getShellEnvironment("ses_root", "a"), { HERD_THREAD: "ses_root", HERD_AGENT: "parent,ses_root" });
      assert.deepEqual(await host.getShellEnvironment("ses_grandchild", "b"), { HERD_THREAD: "ses_root", HERD_AGENT: "sub:ses_grandchild,ses_grandchild" });
      assert.deepEqual(await host.getShellEnvironment("ses_unknown", "c"), {});
    });

    test("OpenCode " + version + ": without a board, no process starts after a tool", async (context) => {
      const { countCalls } = useHome(context);
      const host = await start();
      await host.runTool("ses_root");
      await host.runTool("ses_child");
      assert.equal(countCalls(), 0);
      await host.getSystem("ses_root");
      await host.getSystem("ses_root");
      assert.equal(countCalls(), 1);
    });

    test("OpenCode " + version + ": a missing herd changes nothing", async (context) => {
      const { env, bin } = useHome(context);
      herd({ ...env, HERD_THREAD: "ses_root" }, "init", "work");
      rmSync(join(bin, "herd"));
      process.env.PATH = bin;
      const host = await start();
      assert.equal(await host.getSystem("ses_root"), "");
      assert.doesNotMatch(JSON.stringify(await host.runTool("ses_root")), /[Hh]erd/);
    });
  }

  /** An OpenCode 2 host with one post that waits for ses_root. */
  async function startWithNews(context) {
    const { env } = useHome(context);
    const host = await startV2();
    const board = herd({ ...env, HERD_THREAD: "ses_root" }, "init", "work");
    await host.runTool("ses_root");
    herd(env, "post", board, "careful", "--from", "sub:x");
    return host;
  }

  test("OpenCode 2: a failed tool also brings the news", async (context) => {
    const host = await startWithNews(context);
    const { error } = await host.runTool("ses_root", { status: "error", error: { message: "no such file" } });
    assert.match(error.message, /^no such file\n\n.*careful/s);
  });

  test("OpenCode 2: the news waits for the end of Code Mode and keeps a structured result", async (context) => {
    const host = await startWithNews(context);
    const inner = { status: "completed", result: { output: { rows: 1 } } };
    assert.deepEqual((await host.runTool("ses_root", inner, { codemode: true })).result, { output: { rows: 1 } });
    const { result } = await host.runTool("ses_root", inner, { tool: "execute" });
    assert.deepEqual(result.output, { rows: 1 });
    assert.equal(result.content[0].text, '{"rows":1}');
    assert.match(result.content[1].text, /careful/);
  });

  test("OpenCode 2: shells that start in another order than their calls get their own agent", async (context) => {
    useHome(context);
    const { hooks } = await startV2();
    for (const sessionID of ["ses_root", "ses_child"]) {
      await hooks["tool.execute.before"]({ tool: "shell", id: sessionID, sessionID, codemode: false, input: { command: "echo " + sessionID } });
    }
    for (const sessionID of ["ses_child", "ses_root"]) {
      const event = { command: "echo " + sessionID, env: {} };
      await hooks["shell.create.before"](event);
      assert.ok(event.env.HERD_AGENT.endsWith("," + sessionID));
    }
    const typed = { command: "echo ses_root", env: {} };
    await hooks["shell.create.before"](typed);
    assert.deepEqual(typed.env, {}, "a command that no agent runs has no agent");
  });

  test("OpenCode 1: the news also reaches the model after an MCP tool", async (context) => {
    const { env } = useHome(context);
    const host = await startV1();
    herd({ ...env, HERD_THREAD: "ses_root" }, "init", "work");
    const { content } = await host.runTool("ses_root", { content: [{ type: "text", text: "row" }] });
    assert.deepEqual(content[0], { type: "text", text: "row" });
    assert.match(content[1].text, /^Herd board: /);
  });
});

describe("install.sh", { skip: process.platform + process.arch !== "linuxx64" && "there is a release only for linux x86_64" }, () => {
  const FILE = "/herd-linux-x86_64";
  const { [FILE]: binary, [FILE + ".sha256"]: checksum } = RELEASE;

  /** Runs the installer as "curl | sh" does, against a release with these files. */
  async function install(files, { env, args = [] } = {}) {
    const release = await startRelease(files);
    const { home, env: base } = makeHome();
    const directory = join(home, ".local/bin");
    const all = { ...base, PATH: directory + ":/usr/bin:/bin", HERD_DOWNLOAD_URL: release.url, INSTALLER: join(REPO, "install.sh"), ...env?.(home) };
    const result = await runWhileServing("/bin/sh", ["-c", 'cat "$INSTALLER" | sh -s -- "$@"', "sh", ...args], { env: all, cwd: home });
    release.close();
    return { ...result, home, directory };
  }

  test("it installs the binary of the release", async () => {
    const { status, stderr, directory } = await install(RELEASE);
    assert.deepEqual([status, stderr], [0, ""]);
    assert.deepEqual(readdirSync(directory), ["herd"]);
    assert.equal(run(join(directory, "herd"), ["--version"]).stdout, "herd 0.1.3\n");
  });

  test("it says when the directory is not on PATH, or when another herd comes first", async () => {
    const elsewhere = await install(RELEASE, { env: (home) => ({ HERD_INSTALL_DIR: join(home, "my tools") }) });
    assert.equal(elsewhere.status, 0);
    assert.ok(existsSync(join(elsewhere.home, "my tools/herd")));
    assert.match(elsewhere.stderr, /my tools is not on PATH/);

    const other = mkdtempSync(join(makeHome().home, "other-"));
    writeFileSync(join(other, "herd"), "#!/bin/sh\necho Laravel Herd\n");
    chmodSync(join(other, "herd"), 0o755);
    const hidden = await install(RELEASE, { env: () => ({ PATH: other + ":/usr/bin:/bin" }) });
    assert.equal(hidden.status, 0);
    assert.match(hidden.stderr, /another program is the herd on PATH/);
  });

  for (const [problem, files, message] of [
    ["a wrong checksum", { [FILE]: "not herd", [FILE + ".sha256"]: checksum }, /checksum of herd-linux-x86_64 is wrong/],
    ["an empty checksum", { [FILE]: binary, [FILE + ".sha256"]: "" }, /sha256 is empty/],
    ["no checksum", { [FILE]: binary }, /could not download .*sha256/],
    ["no binary", { [FILE + ".sha256"]: checksum }, /could not download/],
  ]) {
    test(problem + " installs nothing", async () => {
      const { status, stderr, directory } = await install(files);
      assert.equal(status, 1);
      assert.match(stderr, message);
      assert.equal(existsSync(directory), false);
    });
  }

  test("a failed update keeps the herd that is there", async () => {
    const setup = (home) => {
      mkdirSync(join(home, ".local/bin"), { recursive: true });
      writeFileSync(join(home, ".local/bin/herd"), "old");
      return {};
    };
    const { status, directory } = await install({}, { env: setup });
    assert.equal(status, 1);
    assert.equal(readFileSync(join(directory, "herd"), "utf8"), "old");
    assert.deepEqual(readdirSync(directory), ["herd"]);
  });

  test("it refuses an adapter it does not know, and --build without blood", async () => {
    const unknown = await install(RELEASE, { args: ["cursor"] });
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown argument cursor/);
    assert.equal(existsSync(unknown.directory), false);
    const build = await install(RELEASE, { args: ["--build"], env: (home) => ({ PATH: makeToolsWithoutBlood(home) }) });
    assert.equal(build.status, 1);
    assert.match(build.stderr, /--build needs blood on PATH/);
  });

  test("--build in a checkout installs what blood makes", () => {
    const { home, bin, env } = makeHome();
    rmSync(join(bin, "herd"));
    // Stands in for the compiler: blood build --release -o <file>.
    writeFileSync(join(bin, "blood"), '#!/bin/sh\n[ "$1 $2 $3" = "build --release -o" ] && [ -f package.blood ] && cp "' + BINARY + '" "$4"\n');
    chmodSync(join(bin, "blood"), 0o755);
    const { status, stderr } = run(join(REPO, "install.sh"), ["--build"], { env: { ...env, HERD_INSTALL_DIR: bin }, cwd: home });
    assert.deepEqual([status, stderr], [0, ""]);
    assert.equal(run(join(bin, "herd"), ["--version"]).stdout, "herd 0.1.3\n");
  });

  function makeToolsWithoutBlood(home) {
    const tools = join(home, "tools");
    mkdirSync(tools);
    for (const name of ["sh", "cat", "mktemp", "rm", "uname", "dirname"]) {
      const { stdout } = run("sh", ["-c", "command -v " + name], { env: process.env });
      writeFileSync(join(tools, name), '#!/bin/sh\nexec ' + stdout.trim() + ' "$@"\n');
      chmodSync(join(tools, name), 0o755);
    }
    return tools;
  }
});
