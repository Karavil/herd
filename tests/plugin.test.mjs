// node --test tests/plugin.test.mjs
// Runs the Capy plugin's hooks with the packed program, each agent with a home of its own. Needs linux x64.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

const repo = join(import.meta.dirname, "..");
const scratch = fs.mkdtempSync(join(tmpdir(), "herd-test-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
for (const name of Object.keys(process.env)) if (/^(HERD|CODEX|CLAUDE)_|^BASH_ENV$/.test(name)) delete process.env[name];

const plugin = join(scratch, "plugin");
for (const part of ["plugin.json", "hooks.ts", "src/plugin"]) fs.cpSync(join(repo, part), join(plugin, part), { recursive: true });
const sdk = join(scratch, "node_modules/@capy/plugin-sdk");
fs.mkdirSync(sdk, { recursive: true });
fs.writeFileSync(join(sdk, "package.json"), '{"type":"module","exports":"./index.js"}');
fs.writeFileSync(join(sdk, "index.js"), "export const definePlugin = (plugin) => plugin;");
const definition = (await import(pathToFileURL(join(plugin, "hooks.ts")).href)).default;
const { hooks } = definition;
const { HASH, SIZE } = await import(pathToFileURL(join(plugin, "src/plugin/program.generated.ts")).href);
const PROGRAM = "herd-plugin-" + HASH;

/** Runs a program as Capy's ctx.exec does. */
function spawnProgram(command, args = [], { cwd = scratch, env, timeoutMs = 15_000 } = {}) {
  return new Promise((done) => {
    execFile(command, args, { cwd, env: { ...process.env, ...env }, timeout: timeoutMs }, (error, stdout, stderr) =>
      done({ exitCode: error ? (typeof error.code === "number" ? error.code : null) : 0, stdout, stderr: stderr || (error?.message ?? ""), timedOut: error?.killed ?? false }),
    );
  });
}

// Runs one hook in a process of its own, as Capy does, so that several can run at the same time.
const runner = join(scratch, "runner.mjs");
fs.writeFileSync(
  runner,
  `import { execFile } from "node:child_process";
import plugin from "./plugin/hooks.ts";
const [hook, event, ctx] = process.argv.slice(2);
const exec = (command, args = [], { env, timeoutMs } = {}) => new Promise((done) => {
  execFile(command, args, { env: { ...process.env, ...env }, timeout: timeoutMs }, (error, stdout, stderr) =>
    done({ exitCode: error ? error.code : 0, stdout, stderr }));
});
const answer = await plugin.hooks[hook].run(JSON.parse(event), { ...JSON.parse(ctx), exec });
process.stdout.write(answer?.context ?? "");
`,
);

const bash = (command) => ({ tool: "bash", input: { command }, isError: false, exitCode: 0, summary: "" });
const onFile = (tool, filePath) => ({ tool, input: { filePath }, isError: false, summary: "" });
const onPatch = (...filePaths) => ({ tool: "apply_patch", input: { patch: "", filePaths }, isError: false, summary: "" });

/**
 * Agents of one thread that share a directory of runs. Each has a machine of its own unless it is given a home.
 * `profile` is what the login shell runs, and `path` its PATH.
 */
function makeSwarm() {
  const directory = fs.mkdtempSync(join(scratch, "swarm-"));
  const logs = join(directory, "logs");
  const repoDir = join(directory, "repo");
  fs.mkdirSync(logs);
  fs.mkdirSync(repoDir);
  const addAgent = (subagentPath, { home = join(directory, "home-" + (subagentPath ?? "parent")), mode = "off", profile, path } = {}) => {
    fs.mkdirSync(home, { recursive: true });
    const setProfile = (text) => fs.writeFileSync(join(home, ".bash_profile"), text);
    const search = path ?? [join(home, ".local/bin"), "/usr/bin", "/bin"];
    setProfile(["export PATH='" + search.join(":") + "'", profile ?? "export HERD_DIR='" + logs + "' HERD_NUDGE_MODE='" + mode + "'", ""].join("\n"));
    const pluginDataDir = join(home, "plugin-data");
    const calls = [];
    const facts = {
      repoDir,
      machineKind: "cloud",
      threadCode: "TEST-1",
      threadId: subagentPath === undefined ? "jam_root" : "jam_sub_" + subagentPath.replaceAll(".", "_"),
      rootThreadId: "jam_root",
      ...(subagentPath === undefined ? {} : { parentThreadId: "jam_root", subagentPath }),
      pluginDataDir,
    };
    const ctx = {
      ...facts,
      exec: (command, args, options) => {
        calls.push([command, ...(args ?? [])]);
        return spawnProgram(command, args, options);
      },
    };
    const runHook = (name, event) => {
      process.env.HOME = home;
      return hooks[name].run(event, ctx);
    };
    const runHookAlone = async (name, event) => {
      const { exitCode, stdout, stderr } = await spawnProgram(process.execPath, [runner, name, JSON.stringify(event), JSON.stringify(facts)], { env: { HOME: home } });
      assert.equal(exitCode, 0, stderr);
      return stdout;
    };
    /** What the agent gets when it types a command in its shell. */
    const type = (command) => spawnProgram("bash", ["-lc", command], { env: { HOME: home } });
    const tryHerd = (...args) => spawnProgram(join(pluginDataDir, PROGRAM), args, { env: { HOME: home, HERD_DIR: logs } });
    return {
      home,
      link: join(home, ".local/bin/herd"),
      program: join(pluginDataDir, PROGRAM),
      pluginDataDir,
      ctx,
      calls,
      setProfile,
      type,
      start: (source = "start") => runHook("sessionStart", { source }),
      startAlone: () => runHookAlone("sessionStart", { source: "start" }),
      useTool: (event = bash("true")) => runHook("afterTool", event),
      useToolAlone: (event) => runHookAlone("afterTool", event),
      tryHerd,
      herd: async (...args) => {
        const { exitCode, stdout, stderr } = await tryHerd(...args);
        assert.equal(exitCode, 0, "herd " + args.join(" ") + ": " + stderr);
        return stdout;
      },
    };
  };
  return { directory, repoDir, logs, link: join(logs, ".by-thread/jam_root"), addAgent };
}

/** What an agent is told once, at its first hook on a board. */
const welcome = (run, name = "parent", threadId = "jam_root") =>
  "Herd board: " + run + ". You are " + name + " on it. Post with: herd post " + run + " --from " + name + " <message>, and add --to with a name, such as parent, to tell one agent. Hooks give you what others post, so do not poll. " +
  "When two root threads share a board, each can have a " + name + ", so use thread ids as names there: yours is " + threadId + ". Siblings cannot reach each other with message_agent, so use this board.\n";

/** A parent and two subagents, each on its own machine, whose thread has a run that they all know of. */
async function makeBoard() {
  const swarm = makeSwarm();
  const parent = swarm.addAgent();
  const one = swarm.addAgent("1");
  const two = swarm.addAgent("2");
  for (const agent of [parent, one, two]) assert.equal(await agent.start(), undefined);
  const run = (await parent.herd("init", "test")).trim();
  for (const [agent, name] of [[parent, "parent"], [one, "sub:1"], [two, "sub:2"]]) {
    assert.deepEqual(await agent.useTool(), { context: welcome(run, name, agent.ctx.threadId) });
  }
  return { ...swarm, parent, one, two, run };
}

const post = (agent, run, from, text, ...options) => agent.herd("post", run, text, "--from", from, "--kind", "finding", ...options);

/** The posts in what a hook returned, without their times. The heading and the closing line are not posts. */
const readPosts = (news) =>
  (news?.context ?? "").split("\n").flatMap((line) => {
    const post = /^(\[DIRECT -> [^\]]*\] )?\d{4}-\d\d-\d\dT\S+ (.*)$/.exec(line);
    return post ? [(post[1] ?? "") + post[2]] : [];
  });

const readAuthors = async (agent, run) => JSON.parse(await agent.herd("read", run, "--json")).entries.map(({ from, msg }) => [from, msg]);

const setMachine = (machine) => {
  for (const [name, value] of Object.entries(machine)) Object.defineProperty(process, name, { value, configurable: true, enumerable: true });
};

/** Runs `work` as if this were another machine. */
async function pretendMachine(machine, work) {
  const real = { platform: process.platform, arch: process.arch };
  setMachine(machine);
  try {
    return await work();
  } finally {
    setMachine(real);
  }
}

const OTHER_MACHINES = [{ platform: "darwin", arch: "arm64" }, { platform: "darwin", arch: "x64" }, { platform: "linux", arch: "arm64" }];

const INIT = /^For work with independent parts, rival causes, or a risky design, .*run="\$\(herd init --existing\)".*never secrets\.\n$/;
const AFTER_TOOL = /^5 tool calls in this repository so far, .*run="\$\(herd init --existing\)".*small edit\.\n$/;

test("1. hooks.ts is a static literal, and the plugin imports only what Capy allows", () => {
  const manifest = JSON.parse(fs.readFileSync(join(plugin, "plugin.json"), "utf8"));
  assert.equal(manifest.name, "herd");
  assert.equal(manifest.version, "0.1.4");
  assert.equal(manifest.extensions["ai.capy"].hooks, "./hooks.ts");
  assert.deepEqual(Object.keys(definition), ["name", "hooks"]);
  assert.equal(definition.name, manifest.name);
  assert.deepEqual(
    Object.entries(hooks).map(([event, { description, run, ...fields }]) => [event, typeof description, typeof run, fields]),
    [
      ["sessionStart", "string", "function", { id: "join-board", timeoutSeconds: 45 }],
      ["afterTool", "string", "function", { id: "give-news", match: ["bash", "edit", "write", "apply_patch", "read"] }],
    ],
  );
  const literal = /^export default definePlugin\((\{[\s\S]*\})\);\n$/m.exec(fs.readFileSync(join(plugin, "hooks.ts"), "utf8"))?.[1];
  assert(literal, "no single definePlugin call");
  const bare = literal.replace(/\(\w+, \w+\) => \w+\([\w., ]*\)/g, "0").replace(/"[^"\n]*"/g, "0");
  // Capy reads this without running it, so there are no spreads, calls, variables or shorthand fields.
  assert.match(bare, /^(?:[\s{}[\],]|\d+|[a-zA-Z]+:)+$/);

  const files = fs.readdirSync(plugin, { recursive: true }).filter((file) => file.endsWith(".ts")).map((file) => join(plugin, file));
  assert(files.length > 5);
  for (const file of files.filter((file) => !file.endsWith(".generated.ts"))) {
    const source = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(source, /\brequire\b|\bimport\((?!")/, file);
    for (const [, from] of source.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)["']([^"']+)["']/g)) {
      const isInside = /^\.\.?\//.test(from) && !relative(plugin, join(dirname(file), from)).startsWith("..");
      const isAllowed = from === "@capy/plugin-sdk" || isInside || (from.startsWith("node:") && from !== "node:child_process");
      assert(isAllowed, relative(plugin, file) + " imports " + from);
    }
  }
});

test("2. a tool call in a thread with no board is one stat and no process", async (t) => {
  const { link, addAgent } = makeSwarm();
  const agent = addAgent();
  await agent.start();
  agent.calls.length = 0;
  const { statSync } = fs;
  const stats = [];
  fs.statSync = (path, options) => {
    stats.push(path);
    return statSync(path, options);
  };
  syncBuiltinESMExports();
  try {
    assert.equal(await agent.useTool(), undefined);
  } finally {
    fs.statSync = statSync;
    syncBuiltinESMExports();
  }
  assert.deepEqual(stats, [link]);

  const measure = async (name, event) => {
    const times = [];
    for (let call = 0; call < 10_000; call++) {
      const start = performance.now();
      await agent.useTool(event);
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const micros = (share) => (times[Math.floor(times.length * share)] * 1000).toFixed(1) + " us";
    t.diagnostic("no-board afterTool, " + name + ", 10,000 calls: median " + micros(0.5) + ", p95 " + micros(0.95));
  };
  await measure("nudge off", onFile("read", "a.ts"));
  agent.setProfile("export HERD_NUDGE_MODE=both\n");
  await agent.start();
  agent.calls.length = 0;
  await measure("nudge on", onFile("read", "a.ts"));
  assert.equal(agent.calls.length, 0);
});

test("3. the start of a session names the agent for commands", async (t) => {
  const { parent, one, run, addAgent } = await makeBoard();
  const readState = (agent, file) => fs.readFileSync(join(agent.home, ".herd/state", file), "utf8");
  await t.test("the program is unpacked whole and the root thread is written", () => {
    for (const agent of [parent, one]) {
      assert.equal(fs.statSync(agent.program).size, SIZE);
      assert.equal(readState(agent, "thread"), "jam_root\n");
    }
  });
  await t.test("the agents file holds both names of the agent once, however often a session starts", async () => {
    await one.start();
    assert.equal(readState(parent, "agents/jam_root"), "parent,jam_root\n");
    assert.equal(readState(one, "agents/jam_root"), "sub:1," + one.ctx.threadId + "\n");
  });
  await t.test("post without --from is by that agent", async () => {
    await parent.herd("post", run, "from the parent");
    await one.herd("post", run, "from one");
    assert.deepEqual(await readAuthors(parent, run), [["parent", "from the parent"], ["sub:1", "from one"]]);
  });
  await t.test("post without --from is refused when two agents share a machine", async () => {
    const shared = addAgent("3", { home: parent.home });
    const { context } = await shared.start();
    assert(context.includes(run), context);
    assert.equal(readState(parent, "agents/jam_root"), "parent,jam_root\nsub:3," + shared.ctx.threadId + "\n");
    const { exitCode, stderr } = await parent.tryHerd("post", run, "whose?");
    assert.equal(exitCode, 2);
    assert.match(JSON.parse(stderr).message, /parent.*sub:3/);
    assert.equal((await readAuthors(parent, run)).length, 2);
  });
});

test("4. each post reaches the agents it is for, once", async (t) => {
  await t.test("a broadcast reaches all but its author", async () => {
    const { parent, one, two, run } = await makeBoard();
    await post(one, run, "sub:1", "to all");
    assert.deepEqual(readPosts(await parent.useTool()), ["sub:1 finding: to all"]);
    assert.deepEqual(readPosts(await two.useTool()), ["sub:1 finding: to all"]);
    for (const agent of [parent, one, two]) assert.equal(await agent.useTool(), undefined);
  });
  await t.test("the parent is not told what it posted as parent", async () => {
    const { parent, one, two, run } = await makeBoard();
    await post(parent, run, "parent", "to all");
    for (const agent of [one, two]) assert.deepEqual(readPosts(await agent.useTool()), ["parent finding: to all"]);
    assert.equal(await parent.useTool(), undefined);
  });
  await t.test("a direct post reaches only the agent it names, with a badge", async () => {
    const { parent, one, two, run } = await makeBoard();
    await post(parent, run, "parent", "for one", "--to", "sub:1");
    assert.deepEqual(readPosts(await one.useTool()), ["[DIRECT -> sub:1] parent finding: for one"]);
    assert.equal(await two.useTool(), undefined);
  });
});

test("5. a muted agent is told nothing, and what it missed once it is unmuted", async () => {
  const { parent, one, two, run } = await makeBoard();
  await parent.herd("mute", run, "sub:1");
  await post(parent, run, "parent", "missed");
  assert.equal(await one.useTool(), undefined);
  assert.deepEqual(readPosts(await two.useTool()), ["parent finding: missed"]);
  await parent.herd("unmute", run, "sub:1");
  assert.deepEqual(readPosts(await one.useTool()), ["parent finding: missed"]);
  assert.equal(await one.useTool(), undefined);
});

test("6. a burst is cut to what matters most, and says how to read the rest", async () => {
  const { parent, one, two, run } = await makeBoard();
  await parent.herd("post", run, "early warn", "--from", "parent", "--kind", "warn");
  await post(parent, run, "parent", "early direct", "--to", "sub:1");
  for (let nth = 1; nth <= 60; nth++) await post(two, run, "sub:2", "burst " + nth);
  const news = await one.useTool();
  const posts = readPosts(news);
  assert(posts.length <= 20, posts.length + " posts");
  // Printed oldest first: the two early posts, and then an unbroken run of the newest findings.
  const newest = Array.from({ length: posts.length - 2 }, (_, index) => "sub:2 finding: burst " + (60 - (posts.length - 3) + index));
  assert.deepEqual(posts, ["parent warn: early warn", "[DIRECT -> sub:1] parent finding: early direct", ...newest]);
  const more = /^\.\.\. \+(\d+) more posts \(run: herd (read .+)\)$/m.exec(news.context);
  assert(more, "no line about the posts left out");
  assert.equal(Number(more[1]), 62 - posts.length);
  const rest = await one.herd(...more[2].split(" "));
  assert.equal(readPosts({ context: rest }).length, 62);
  assert.equal(await one.useTool(), undefined);
});

test("7. closing a run brings tool calls back to no process and keeps the logs", async () => {
  const { parent, one, run, link } = await makeBoard();
  await post(one, run, "sub:1", "kept");
  const board = join(run, "board");
  const readLogs = () => fs.readdirSync(board).filter((file) => file.endsWith(".jsonl")).map((file) => [file, fs.readFileSync(join(board, file), "utf8")]);
  const logs = readLogs();
  assert.equal(logs.length, 1);
  parent.calls.length = 0;
  assert.deepEqual(readPosts(await parent.useTool()), ["sub:1 finding: kept"]);
  assert.equal(parent.calls.length, 1);
  await parent.herd("close", run);
  parent.calls.length = 0;
  assert.equal(await parent.useTool(), undefined);
  assert.equal(parent.calls.length, 0);
  assert.equal(fs.existsSync(link), false);
  assert.deepEqual(readLogs(), logs);
});

test("8. on another machine the hooks use the herd that a login shell finds, or do nothing", async (t) => {
  const { directory, one, run, addAgent } = await makeBoard();
  await post(one, run, "sub:1", "news");
  const makeBin = (name, make) => {
    const bin = join(directory, name);
    fs.mkdirSync(bin);
    make(join(bin, "herd"));
    return bin;
  };
  const real = makeBin("real", (path) => fs.symlinkSync(one.program, path));
  const other = makeBin("other", (path) => fs.writeFileSync(path, "#!/bin/sh\necho 'Another Herd 1.2.3'\n", { mode: 0o755 }));
  for (const [index, machine] of OTHER_MACHINES.entries()) {
    await t.test(machine.platform + " " + machine.arch, () =>
      pretendMachine(machine, async () => {
        const withHerd = addAgent("7." + index, { path: [real, "/usr/bin", "/bin"] });
        assert.deepEqual(readPosts(await withHerd.start()), ["sub:1 finding: news"]);
        await post(one, run, "sub:1", "more " + index, "--to", "sub:7." + index);
        assert.deepEqual(readPosts(await withHerd.useTool()), ["[DIRECT -> sub:7." + index + "] sub:1 finding: more " + index]);
        assert.equal(withHerd.calls.at(-1)[0], join(real, "herd"));
        assert.equal(fs.existsSync(withHerd.program), false);
        assert.equal(fs.existsSync(withHerd.link), false);

        for (const [name, path] of [["8.", ["/usr/bin", "/bin"]], ["9.", [other, "/usr/bin", "/bin"]]]) {
          const without = addAgent(name + index, { path });
          assert.equal(await without.start(), undefined);
          without.calls.length = 0;
          assert.equal(await without.useTool(), undefined);
          assert.equal(without.calls.length, 0);
          assert.equal(fs.existsSync(without.program), false);
          assert.equal(fs.existsSync(without.link), false);
        }

        const mute = addAgent("6." + index);
        mute.ctx.exec = async () => ({ exitCode: null, stdout: "", stderr: "no bash" });
        assert.equal(await mute.start(), undefined);
        assert.equal(await mute.useTool(), undefined);
      }),
    );
  }
  await t.test("a root agent is nudged only where it can run herd", () =>
    pretendMachine(OTHER_MACHINES[0], async () => {
      const lone = makeSwarm();
      assert.match((await lone.addAgent(undefined, { mode: "both", path: [real, "/usr/bin", "/bin"] }).start()).context, INIT);
      const without = lone.addAgent(undefined, { mode: "both", home: join(lone.directory, "bare"), path: ["/usr/bin", "/bin"] });
      assert.equal(await without.start(), undefined);
      for (let call = 0; call < 6; call++) assert.equal(await without.useTool(onFile("read", "a.ts")), undefined);
    }),
  );
});

test("9. a problem on a machine the program is built for is thrown, so that Capy warns", async () => {
  const { parent, link, addAgent } = await makeBoard();
  const broken = addAgent("4");
  const { exec } = broken.ctx;
  broken.ctx.exec = async (command, ...rest) => (command === "bash" ? exec(command, ...rest) : { exitCode: 126, stdout: "", stderr: "cannot execute" });
  await assert.rejects(broken.start(), { message: "herd does not start on this machine: cannot execute" });
  assert.deepEqual(fs.readdirSync(broken.pluginDataDir), []);
  broken.ctx.exec = exec;
  broken.setProfile("exit 3\n");
  await assert.rejects(broken.start(), /bash -lc gave no answer/);
  fs.writeFileSync(link, "../elsewhere\n");
  await assert.rejects(parent.useTool(), /^Error: herd hook-sync: .*"error":"bad_link"/);
});

test("10. HERD_DIR and HERD_NUDGE_MODE come from the hook's environment, or else from a login shell", async (t) => {
  const openBoard = async (options) => {
    const swarm = makeSwarm();
    const agent = swarm.addAgent(undefined, options?.(swarm));
    await agent.start();
    return { ...swarm, agent, run: (await agent.herd("init", "test")).trim() };
  };
  await t.test("from a login shell only", async () => {
    const { agent, run } = await openBoard();
    assert.equal(process.env.HERD_DIR, undefined);
    assert.equal((await agent.useTool()).context, welcome(run));
  });
  await t.test("from a login shell that prints noise before, between and after", async () => {
    const { agent, run } = await openBoard(({ logs }) => ({
      profile: [
        "echo 'Welcome! HERD_DIR=/wrong'; printf 'no newline %s'; echo warning >&2; set -u",
        "trap 'echo bye; echo HERD_NUDGE_MODE=init' EXIT",
        "export HERD_DIR='" + logs + "' HERD_NUDGE_MODE=off",
      ].join("\n"),
    }));
    assert.equal((await agent.useTool()).context, welcome(run));
  });
  await t.test("the default place when neither sets it", async () => {
    const agent = makeSwarm().addAgent(undefined, { profile: "export HERD_NUDGE_MODE=off" });
    await agent.start();
    const run = (await agent.type("herd init test")).stdout.trim();
    assert.equal(run.startsWith(join(agent.home, ".herd/runs/")), true, run);
    assert.equal((await agent.useTool()).context, welcome(run));
  });
  await t.test("the hook's environment wins", async () => {
    const { logs, addAgent } = makeSwarm();
    const agent = addAgent(undefined, { profile: "export HERD_DIR=/wrong HERD_NUDGE_MODE=both" });
    Object.assign(process.env, { HERD_DIR: logs, HERD_NUDGE_MODE: "off" });
    try {
      assert.equal(await agent.start(), undefined);
    } finally {
      delete process.env.HERD_DIR;
      delete process.env.HERD_NUDGE_MODE;
    }
    const run = (await agent.herd("init", "test")).trim();
    assert.equal((await agent.useTool()).context, welcome(run));
  });
  await t.test("a plugin added in the middle of a session still gives news", async () => {
    const swarm = makeSwarm();
    const helper = swarm.addAgent("1", { profile: "" });
    await helper.start();
    const late = swarm.addAgent(undefined, { profile: "", home: helper.home });
    const run = (await helper.type("herd init test")).stdout.trim();
    assert.match((await late.useTool()).context, new RegExp("^Herd board: " + run + "\\. You are parent on it\\."));
  });
});

test("11. the init nudge comes once, at the first start of a root thread with no board", async (t) => {
  for (const [mode, isNudged] of [["both", true], ["init", true], ["", true], ["surprise", true], ["after_tool", false], ["off", false]]) {
    await t.test("HERD_NUDGE_MODE=" + mode, async () => {
      const agent = makeSwarm().addAgent(undefined, { mode });
      assert.equal(await agent.start("compact"), undefined);
      const answer = await agent.start();
      if (isNudged) assert.match(answer.context, INIT);
      else assert.equal(answer, undefined);
      assert.equal(await agent.start(), undefined);
    });
  }
  await t.test("not in a subagent", async () => {
    assert.equal(await makeSwarm().addAgent("1", { mode: "both" }).start(), undefined);
  });
  await t.test("not in a thread with a board, also after it closes", async () => {
    const { addAgent } = makeSwarm();
    const helper = addAgent("1");
    await helper.start();
    const run = (await helper.herd("init", "test")).trim();
    const agent = addAgent(undefined, { mode: "both" });
    assert.equal((await agent.start()).context, welcome(run));
    await helper.herd("close", run);
    assert.equal(await agent.start(), undefined);
    for (let call = 0; call < 6; call++) assert.equal(await agent.useTool(onFile("read", "a.ts")), undefined);
  });
  await t.test("once when sessions start at the same time", async () => {
    const agent = makeSwarm().addAgent(undefined, { mode: "both" });
    const answers = await Promise.all(Array.from({ length: 6 }, () => agent.startAlone()));
    assert.equal(answers.filter((answer) => INIT.test(answer)).length, 1);
    assert.equal(answers.filter((answer) => answer === "").length, 5);
  });
});

test("12. the after_tool nudge comes once, after the 5th call in the repository by an agent alone", async (t) => {
  const readFile = onFile("read", "src/a.ts");
  const startAgent = async (mode, subagentPath) => {
    const swarm = makeSwarm();
    const agent = swarm.addAgent(subagentPath, { mode });
    await agent.start();
    return { ...swarm, agent };
  };
  const useTools = async (agent, count) => {
    const answers = [];
    for (let call = 0; call < count; call++) answers.push(await agent.useTool(readFile));
    return answers;
  };
  for (const [mode, isNudged] of [["both", true], ["after_tool", true], ["", true], ["surprise", true], ["init", false], ["off", false]]) {
    await t.test("HERD_NUDGE_MODE=" + mode, async () => {
      const { agent } = await startAgent(mode);
      const answers = await useTools(agent, 12);
      const [fifth] = answers.splice(4, 1);
      if (isNudged) assert.match(fifth.context, AFTER_TOOL);
      else assert.equal(fifth, undefined);
      assert.deepEqual(answers, Array(11).fill(undefined));
    });
  }
  await t.test("not in a subagent", async () => {
    const { agent } = await startAgent("both", "1");
    assert.deepEqual(await useTools(agent, 6), Array(6).fill(undefined));
  });
  await t.test("not with another agent on the machine", async () => {
    const { agent, addAgent } = await startAgent("both");
    await addAgent("1", { home: agent.home }).start();
    assert.deepEqual(await useTools(agent, 6), Array(6).fill(undefined));
  });
  await t.test("not with a board, also after it closes", async () => {
    const { agent } = await startAgent("both");
    await useTools(agent, 4);
    const run = (await agent.herd("init", "test")).trim();
    assert.match((await agent.useTool(readFile)).context, /^Herd board: /);
    assert.deepEqual(await useTools(agent, 6), Array(6).fill(undefined));
    await agent.herd("close", run);
    assert.deepEqual(await useTools(agent, 6), Array(6).fill(undefined));
  });
  await t.test("once when hooks run at the same time, and no call is lost", async () => {
    const { agent } = await startAgent("both");
    const answers = await Promise.all(Array.from({ length: 16 }, () => agent.useToolAlone(readFile)));
    assert.equal(answers.filter((answer) => /^\d+ tool calls in this repository so far/.test(answer)).length, 1);
    assert.equal(answers.filter((answer) => answer === "").length, 15);

    const { agent: exact } = await startAgent("both");
    const first = await Promise.all(Array.from({ length: 4 }, () => exact.useToolAlone(readFile)));
    assert.deepEqual(first, Array(4).fill(""));
    assert.match((await exact.useTool(readFile)).context, AFTER_TOOL);
  });
  await t.test("which calls count", async () => {
    const { agent, repoDir, directory } = await startAgent("both");
    const calls = join(agent.pluginDataDir, "threads/jam_root.calls");
    const isCounted = async (event) => {
      fs.rmSync(calls, { force: true });
      assert.equal(await agent.useTool(event), undefined);
      return fs.existsSync(calls);
    };
    const inside = [
      ...["read", "edit", "write"].flatMap((tool) => [onFile(tool, "src/a.ts"), onFile(tool, join(repoDir, "a.ts"))]),
      onPatch("/elsewhere/a.ts", "src/a.ts"),
      bash("rg 'a|b' src"),
      bash("sed -n '/start/,/end/p' src/a.ts 2>/dev/null"),
      bash("cd src && ls"),
      bash("git status && npm test"),
      bash("cd /tmp; cat " + join(repoDir, "a.ts")),
      bash("cd '" + repoDir + "' && CI=1 npm test > /dev/null 2>&1"),
      bash("for file in *.ts; do wc -l $file; done"),
    ];
    for (const event of inside) assert.equal(await isCounted(event), true, JSON.stringify(event));
    const outside = [
      ...["read", "edit", "write"].flatMap((tool) => [onFile(tool, "/etc/hosts"), onFile(tool, "~/notes.md"), onFile(tool, repoDir + "-other/a.ts")]),
      onPatch("/elsewhere/a.ts"),
      bash("gh pr view 1 --json title --jq '.a | .b'"),
      bash("gh pr list | head -3"),
      bash('run="$(herd init --existing)"; herd post "$run" "rg found it; see a.ts"'),
      bash("run=$(herd init --existing)"),
      bash(join(agent.home, ".local/bin/herd") + " status x"),
      bash("git status --short && git log -3 | cat && git fetch origin"),
      bash("cd /tmp && ls"),
      bash("cd " + directory + " && npm test"),
      bash("ls ~/notes /var/log"),
      bash("git commit -F - <<'EOF'\nFix the parser\n\nnpm test passes\nEOF"),
      bash("# npm test\necho done; sleep 5; true"),
      bash(""),
    ];
    for (const event of outside) assert.equal(await isCounted(event), false, JSON.stringify(event));
  });
});

test("13. herd is a command in the agent's shell after the first start", async (t) => {
  const typeVersion = async (agent, command = "herd") => (await agent.type(command + " --version")).stdout;
  await t.test("a link is made when the shell has no herd", async () => {
    const agent = makeSwarm().addAgent();
    assert.equal(await agent.start(), undefined);
    assert.equal(fs.readlinkSync(agent.link), agent.program);
    assert.equal(await typeVersion(agent), "herd 0.1.4\n");
  });
  await t.test("a link of an older version is replaced, also when it leads nowhere", async () => {
    for (const isThere of [true, false]) {
      const agent = makeSwarm().addAgent();
      const old = join(agent.home, "old-data/herd-plugin-0123456789ab");
      fs.mkdirSync(dirname(old), { recursive: true });
      if (isThere) fs.writeFileSync(old, "#!/bin/sh\necho herd 0.0.9\n", { mode: 0o755 });
      fs.mkdirSync(dirname(agent.link), { recursive: true });
      fs.symlinkSync(old, agent.link);
      assert.equal(await agent.start(), undefined);
      assert.equal(fs.readlinkSync(agent.link), agent.program);
      assert.deepEqual(fs.readdirSync(dirname(agent.link)), ["herd"]);
    }
  });
  await t.test("what something else made is left alone", async () => {
    const elsewhere = "/opt/herd/bin/herd";
    const cases = [
      ["a herd of the person's own", (link, agent) => (fs.writeFileSync(link, "#!/bin/sh\necho herd 0.0.9\n", { mode: 0o755 }), undefined)],
      ["another program called herd", (link, agent) => (fs.writeFileSync(link, "#!/bin/sh\necho Another Herd 1.2.3\n", { mode: 0o755 }), agent.program)],
      ["a file that is no program", (link, agent) => (fs.writeFileSync(link, "notes"), agent.program)],
      ["a link that leads nowhere", (link, agent) => (fs.symlinkSync(elsewhere, link), agent.program)],
    ];
    for (const [name, make] of cases) {
      const agent = makeSwarm().addAgent();
      fs.mkdirSync(dirname(agent.link), { recursive: true });
      const command = make(agent.link, agent);
      const describe = () => (fs.lstatSync(agent.link).isSymbolicLink() ? fs.readlinkSync(agent.link) : fs.readFileSync(agent.link, "utf8"));
      const before = describe();
      const answer = await agent.start();
      assert.equal(describe(), before, name);
      assert.equal(answer?.context, command && "Run herd as " + command + " here, because your shell does not find it by name.\n", name);
      if (command) assert.equal(await typeVersion(agent, command), "herd 0.1.4\n");
    }
  });
  await t.test("no link is made when the shell finds herd elsewhere", async () => {
    const { directory, addAgent } = makeSwarm();
    const bin = join(directory, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(join(bin, "herd"), "#!/bin/sh\necho herd 0.0.9\n", { mode: 0o755 });
    const agent = addAgent(undefined, { path: [bin, "/usr/bin", "/bin"] });
    assert.equal(await agent.start(), undefined);
    assert.equal(fs.existsSync(agent.link), false);
  });
  await t.test("the full path is given when ~/.local/bin is not on the PATH, or cannot be made", async () => {
    const agent = makeSwarm().addAgent(undefined, { mode: "both", path: ["/usr/bin", "/bin"] });
    const { context } = await agent.start();
    assert(context.startsWith("Run herd as " + agent.link + " here"), context);
    assert(context.includes('run="$(' + agent.link + ' init --existing)"'), context);
    assert.equal(await typeVersion(agent, agent.link), "herd 0.1.4\n");
    const blocked = makeSwarm().addAgent();
    fs.writeFileSync(join(blocked.home, ".local"), "");
    assert((await blocked.start()).context.startsWith("Run herd as " + blocked.program + " here"));
  });
  await t.test("agents that start on one machine at the same time all end with one working link", async () => {
    const { addAgent } = makeSwarm();
    const parent = addAgent();
    const agents = [parent, ...["1", "2", "3", "4", "5"].map((path) => addAgent(path, { home: parent.home }))];
    assert.deepEqual(await Promise.all(agents.map((agent) => agent.startAlone())), Array(6).fill(""));
    assert.equal(fs.readlinkSync(parent.link), parent.program);
    assert.deepEqual(fs.readdirSync(dirname(parent.link)), ["herd"]);
    assert.deepEqual(fs.readdirSync(parent.pluginDataDir).sort(), [PROGRAM, "threads"].sort());
    assert.equal(await typeVersion(parent), "herd 0.1.4\n");
    assert.equal(fs.readFileSync(join(parent.home, ".herd/state/agents/jam_root"), "utf8").trim().split("\n").length, 6);
  });
});

test("14. a hook leaves a receipt that status shows", async () => {
  const { parent, one, run } = await makeBoard();
  await post(parent, run, "parent", "read me");
  const receipt = join(run, ".seen/sub%3A1");
  const readCursor = () => (fs.existsSync(receipt) ? JSON.parse(fs.readFileSync(receipt, "utf8")).cursor : undefined);
  const before = readCursor();
  await one.useTool();
  assert.notEqual(readCursor(), before);
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt, "utf8")).names, ["sub:1", one.ctx.threadId]);
  assert.match(await parent.herd("status", run), /sub:1/);
});

test("15. a board made with init --dir delivers through the hooks", async () => {
  const { directory, link, addAgent } = makeSwarm();
  const parent = addAgent();
  const one = addAgent("1");
  for (const agent of [parent, one]) await agent.start();
  const place = join(directory, "elsewhere/board of mine");
  const run = (await parent.herd("init", "--dir", place)).trim();
  assert.equal(run, place);
  assert.equal(fs.readFileSync(link, "utf8").trim(), place);
  await post(parent, run, "parent", "over here");
  assert.deepEqual(readPosts(await one.useTool()), ["parent finding: over here"]);
});

test("16. agents that all run herd init --existing at once share one board", async () => {
  const { logs, addAgent } = makeSwarm();
  const parent = addAgent();
  const agents = [parent, ...["1", "2", "3", "4", "5"].map((path) => addAgent(path))];
  for (const agent of agents) await agent.start();
  const runs = await Promise.all(agents.map((agent) => agent.type("herd init --existing")));
  assert.deepEqual(runs.map(({ stderr }) => stderr), Array(6).fill(""));
  assert.equal(new Set(runs.map(({ stdout }) => stdout)).size, 1);
  const run = runs[0].stdout.trim();
  assert.deepEqual(fs.readdirSync(logs).filter((name) => !name.startsWith(".")).map((name) => join(logs, name)), [run]);
  await post(agents[3], run, "sub:3", "hello");
  assert.deepEqual(readPosts(await agents[5].useTool()), ["sub:3 finding: hello"]);
});

test("17. with no HERD_DIR, the program, the plugin and the OpenCode adapter keep runs in the same place", async (t) => {
  const copies = ["src/plugin/runs.ts", "adapters/opencode/src/runs.ts"].map((file) => join(repo, file));
  const [ours, theirs] = await Promise.all(copies.map((file) => import(pathToFileURL(file).href)));
  assert.equal(fs.readFileSync(copies[0], "utf8"), fs.readFileSync(copies[1], "utf8"));
  const program = await makeSwarm().addAgent(undefined, { profile: "" });
  await program.start();
  // A name that ends in ! is a drive that nobody can write to, and one that ends in ~ is a file.
  const layouts = [
    [["org-b", "org-a", "project-a", "project-user-a", "user-a"], "org-a"],
    [["org-a!", "org-b", "project-a"], "org-b"],
    [["org-a~", "org-b!", "project-b", "project-a", "project-user-a"], "project-a"],
    [["project-user-a", "project-z", "user-a"], "project-z"],
    [["project-a!", "project-user-b", "project-user-a", "user-a"], "project-user-a"],
    [["project-user-a!", "user-b", "user-a", "captain-a"], "user-a"],
    [["org-B", "org-a", "org-1"], "org-1"],
    [["captain-a", "automation-a", "organization", "user-a!"], undefined],
    [[], undefined],
    [undefined, undefined],
  ];
  for (const [names, chosen] of layouts) {
    await t.test(JSON.stringify(names) + " gives " + (chosen ?? "the home directory"), async () => {
      const home = fs.mkdtempSync(join(scratch, "home-"));
      const drives = join(home, ".capy/drive");
      if (names !== undefined) fs.mkdirSync(drives, { recursive: true });
      for (const name of names ?? []) {
        const path = join(drives, name.replace(/[!~]$/, ""));
        if (name.endsWith("~")) fs.writeFileSync(path, "");
        else fs.mkdirSync(path, { mode: name.endsWith("!") ? 0o500 : 0o700 });
      }
      const expected = join(chosen === undefined ? home : join(drives, chosen), ".herd/runs");
      process.env.HOME = home;
      assert.deepEqual([ours.findRuns(), theirs.findRuns()], [expected, expected]);
      assert.deepEqual(names === undefined ? [] : fs.readdirSync(drives, { recursive: true }).filter((name) => name.includes(".herd")), []);
      const env = { HOME: home, HERD_DIR: "" };
      const { stdout, stderr } = await spawnProgram(program.program, ["init", "place"], { env });
      assert.equal(dirname(stdout.trim()), expected, stderr);
      const elsewhere = join(home, "elsewhere");
      assert.equal(dirname((await spawnProgram(program.program, ["init", "place"], { env: { ...env, HERD_DIR: elsewhere } })).stdout.trim()), elsewhere);
    });
  }
});

test("18. agents on machines of their own share the board on Capy Drive with no HERD_DIR", async (t) => {
  /** A drive that every home of this swarm has, as every machine of a thread does. */
  const makeDrive = () => {
    const swarm = makeSwarm();
    const drives = join(swarm.directory, "drive");
    fs.mkdirSync(join(drives, "org-a"), { recursive: true });
    const addAgent = (path, { isMounted = true, profile = "export HERD_NUDGE_MODE=off" } = {}) => {
      const agent = swarm.addAgent(path, { profile });
      const mount = () => {
        fs.mkdirSync(join(agent.home, ".capy"));
        fs.symlinkSync(drives, join(agent.home, ".capy/drive"));
      };
      if (isMounted) mount();
      return { ...agent, mount };
    };
    return { ...swarm, runs: join(drives, "org-a/.herd/runs"), addAgent };
  };
  const readHerdDir = (agent) => JSON.parse(fs.readFileSync(join(agent.pluginDataDir, "threads", agent.ctx.threadId + ".json"), "utf8")).herdDir;

  await t.test("a post reaches the other machine, whose join leaves the link alone", async () => {
    const { runs, addAgent } = makeDrive();
    const parent = addAgent();
    const one = addAgent("1");
    for (const agent of [parent, one]) {
      await agent.start();
      assert.equal(readHerdDir(agent), join(agent.home, ".capy/drive/org-a/.herd/runs"));
    }
    assert.equal(fs.existsSync(join(runs, "..")), false);
    const run = (await parent.type("herd init --existing")).stdout.trim();
    assert.equal(dirname(run), runs);
    for (const name of ["board", "patches"]) fs.rmdirSync(join(run, name));
    const link = join(runs, ".by-thread/jam_root");
    const before = fs.statSync(link, { bigint: true });
    assert.equal((await one.type("herd init --existing")).stdout.trim(), run);
    const after = fs.statSync(link, { bigint: true });
    assert.deepEqual([after.ino, after.ctimeNs], [before.ino, before.ctimeNs]);
    assert.equal((await parent.type("herd post " + run + " hello")).stderr, "");
    assert.deepEqual(readPosts(await one.useTool()), ["parent finding: hello"]);
    assert.equal(fs.existsSync(join(one.home, ".herd/runs")), false);
  });
  await t.test("HERD_DIR wins over the drive", async () => {
    const { logs, runs, addAgent } = makeDrive();
    const agent = addAgent(undefined, { profile: "export HERD_NUDGE_MODE=off HERD_DIR='" + logs + "'" });
    await agent.start();
    assert.equal(readHerdDir(agent), logs);
    const run = (await agent.type("herd init --existing")).stdout.trim();
    assert.equal(dirname(run), logs);
    assert.equal((await agent.useTool()).context, welcome(run));
    assert.equal(fs.existsSync(runs), false);
  });
  await t.test("a session that started before the drive was there finds it", async () => {
    const { runs, addAgent } = makeDrive();
    const agent = addAgent(undefined, { isMounted: false });
    await agent.start();
    assert.equal(readHerdDir(agent), "");
    agent.mount();
    const run = (await agent.type("herd init --existing")).stdout.trim();
    assert.equal(dirname(run), runs);
    assert.equal((await agent.useTool()).context, welcome(join(agent.home, ".capy/drive/org-a/.herd/runs", basename(run))));
  });
  await t.test("the hooks follow the herd command to a drive that more agents share", async () => {
    const { directory, addAgent } = makeDrive();
    const agent = addAgent();
    const drives = join(directory, "drive");
    fs.renameSync(join(drives, "org-a"), join(drives, "project-a"));
    await agent.start();
    assert.equal(readHerdDir(agent), join(agent.home, ".capy/drive/project-a/.herd/runs"));
    fs.mkdirSync(join(drives, "org-a"));
    const run = (await agent.type("herd init --existing")).stdout.trim();
    assert.equal(dirname(run), join(drives, "org-a/.herd/runs"));
    assert.equal((await agent.useTool()).context, welcome(join(agent.home, ".capy/drive/org-a/.herd/runs", basename(run))));
  });
  await t.test("a board that is open in the home directory stays the board, also for a session that 0.1.1 saved", async () => {
    const { runs, addAgent } = makeDrive();
    const agent = addAgent(undefined, { isMounted: false });
    await agent.start();
    const session = join(agent.pluginDataDir, "threads", agent.ctx.threadId + ".json");
    const { isFound, ...saved } = JSON.parse(fs.readFileSync(session, "utf8"));
    fs.writeFileSync(session, JSON.stringify({ ...saved, program: join(agent.home, "gone"), herdDir: "" }));
    const run = (await agent.type("herd init --existing")).stdout.trim();
    assert.equal(dirname(run), join(agent.home, ".herd/runs"));
    assert.equal((await agent.type("herd post " + run + " --from sub:1 before")).stderr, "");
    agent.mount();
    assert.deepEqual(readPosts(await agent.useTool()), ["sub:1 finding: before"]);
    for (const source of ["start", "compact"]) await agent.start(source);
    assert.equal((await agent.type("herd init --existing")).stdout.trim(), run);
    assert.equal((await agent.type("herd post " + run + " --from sub:1 after")).stderr, "");
    assert.deepEqual(readPosts(await agent.useTool()), ["sub:1 finding: after"]);
    assert.match((await agent.type("herd close " + run)).stdout, /^Closed the board/);
    assert.equal(dirname((await agent.type("herd init --existing")).stdout.trim()), runs);
  });
  await t.test("a link in the home directory hides no board on the drive", async () => {
    const { runs, addAgent } = makeDrive();
    const agent = addAgent();
    await agent.start();
    const link = join(agent.home, ".herd/runs/.by-thread/jam_root");
    fs.mkdirSync(dirname(link), { recursive: true });
    fs.writeFileSync(link, "2026-01-01-removed\n");
    const run = (await agent.type("herd init --existing")).stdout.trim();
    assert.equal(dirname(run), runs);
    fs.mkdirSync(join(agent.home, ".herd/runs/2026-01-01-removed/board"), { recursive: true });
    assert.equal((await agent.type("herd init --existing")).stdout.trim(), run);
    assert.equal((await agent.type("herd post " + run + " --from sub:1 hello")).stderr, "");
    assert.deepEqual(readPosts(await agent.useTool()), ["sub:1 finding: hello"]);
  });
});

test("19. a post that a hook could not give in time comes with the next one", async () => {
  const { parent, one, run } = await makeBoard();
  await post(parent, run, "parent", "hello");
  // The disk is slow to take the receipt, and the harness ends the hook.
  fs.mkdirSync(join(run, ".seen"), { recursive: true });
  const holder = spawn("flock", [join(run, ".seen/.lock"), "sh", "-c", "echo held; read line"], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  const call = ["hook-sync", "--root-thread", "jam_root", "--thread", one.ctx.threadId, "--subagent", "1"];
  const { exitCode } = await spawnProgram(one.program, call, { env: { HOME: one.home, HERD_DIR: dirname(run) }, timeoutMs: 1000 });
  assert.notEqual(exitCode, 0);
  holder.stdin.end("\n");
  await new Promise((resolve) => holder.once("close", resolve));
  assert.deepEqual(readPosts(await one.useTool()), ["parent finding: hello"]);
  assert.equal(await one.useTool(), undefined);
});
