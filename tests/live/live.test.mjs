// Installs each adapter with install.sh into an empty home directory and drives the
// real agent against a scripted model on localhost. An agent that is not on PATH is
// skipped. The prompts and results never leave this machine.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startModel } from "../fixtures/model-server.mjs";
import { RELEASE, REPO, herd, makeHome, run, runWhileServing, startRelease } from "../support.mjs";

const count = (text, part) => text.split(part).length - 1;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The same story for every agent. The model opens the board of its session, hears
 * from another agent, posts, and starts a subagent that hears and posts too.
 */
async function drive(adapter, { shell, spawnStep, setup }) {
  const { home, env } = makeHome();
  const project = join(home, "project");
  mkdirSync(project);
  run("git", ["init", "-q", project], { env });
  const getBoard = () => herd(env, "init", "--existing", "--thread", readThread());
  const readThread = () => readFileSync(join(home, ".herd/state/started"), "utf8").trim();
  const postAsOther = (...args) => herd(env, "post", getBoard(), ...args, "--from", "other");
  const findPost = (text) => herd(env, "read", getBoard(), "--json").includes(text);
  let subagent;

  const model = await startModel({
    "task-one": [
      (request) => {
        [, subagent] = request.match(/You are sub:[\w-]+ on it\. Post with: herd post [^ ]+ --from (sub:[\w-]+)/);
        postAsOther("only-for-the-subagent", "--to", subagent);
        postAsOther("only-for-the-parent", "--to", "parent");
        return shell("echo working");
      },
      () => shell("herd post '" + getBoard() + "' posted-by-the-subagent --from " + subagent),
    ],
    parent: [
      () => {
        // Another session starts on this machine, so its id is now the last one there.
        const file = join(home, ".herd/state/thread");
        writeFileSync(join(home, ".herd/state/started"), readFileSync(file));
        writeFileSync(file, "another-session\n");
        return shell("herd init --existing");
      },
      () => {
        postAsOther("news-for-all");
        return shell("exit 3");
      },
      () => shell("herd post '" + getBoard() + "' posted-by-the-parent"),
      spawnStep,
      async () => {
        for (let tries = 0; tries < 300 && !findPost("posted-by-the-subagent"); tries++) await sleep(100);
        return shell("echo end");
      },
    ],
  });
  const release = await startRelease(RELEASE);
  const { command, args, env: agentEnv } = setup({ home, url: model.url });
  Object.assign(env, agentEnv, { PWD: project });
  const installed = await runWhileServing(join(REPO, "install.sh"), [adapter], { env: { ...env, HERD_INSTALL_DIR: join(home, "bin"), HERD_DOWNLOAD_URL: release.url }, cwd: home });
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const { stdout, stderr } = await runWhileServing(command, args, { cwd: project, env, timeout: 200_000 });
  model.close();
  release.close();

  const log = stdout + stderr;
  const requests = model.getRequests("parent");
  assert.ok(requests.length >= 6, "the model took every step\n" + log);
  const [, afterInit, afterNews] = requests;
  assert.match(afterInit, /Herd board: [^ ]+\. You are parent on it\./, log);
  assert.equal(count(afterInit, "news-for-all"), 0);
  assert.equal(count(afterNews, "other finding: news-for-all"), 1, "the news is in the request after the tool call, also when the command fails");

  const posts = herd(env, "read", getBoard(), "--json");
  assert.match(posts, /"from":"parent"[^\n]*posted-by-the-parent/);
  assert.ok(posts.split("\n").some((line) => line.includes('"from":"' + subagent + '"') && line.includes("posted-by-the-subagent")), posts);

  const last = requests.at(-1);
  assert.equal(count(last, "other finding: news-for-all"), 1, "each post comes once");
  assert.equal(count(last, subagent + " finding: posted-by-the-subagent"), 1);
  assert.equal(count(last, "[DIRECT -> parent]"), 1);
  assert.equal(count(last, "only-for-the-subagent"), 0);
  const lastOfSubagent = model.getRequests("task-one").at(-1);
  assert.equal(count(lastOfSubagent, "[DIRECT -> " + subagent + "]"), 1);
  assert.equal(count(lastOfSubagent, "only-for-the-parent"), 0);
}

const writeJson = (file, value) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};
const readVersion = (name) => {
  const { env, home } = makeHome();
  return run("sh", ["-c", 'command -v "$1" >/dev/null && "$1" --version', "sh", name], { env, cwd: home }).stdout;
};
const skipWithout = (name, version = /\d/) => ({ skip: !version.test(readVersion(name)) && name + " is not on PATH in this version", timeout: 280_000 });

test("Claude Code", skipWithout("claude"), () =>
  drive("claude-code", {
    shell: (command) => ({ name: "Bash", input: { command, description: "step" } }),
    spawnStep: { name: "Agent", input: { description: "one", prompt: "do task-one", subagent_type: "general-purpose", run_in_background: false } },
    setup: ({ url }) => ({
      command: "claude",
      args: ["-p", "go", "--model", "claude-opus-4-6", "--dangerously-skip-permissions"],
      env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "test", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" },
    }),
  }));

test("Codex", skipWithout("codex"), () =>
  drive("codex", {
    shell: (cmd) => ({ name: "exec_command", input: { cmd } }),
    spawnStep: { name: "spawn_agent", namespace: "multi_agent_v1", input: { message: "do task-one", agent_type: "default" } },
    setup: ({ home, url }) => {
      const config = ['model = "gpt-5.2-codex"', 'model_provider = "local"', "[model_providers.local]", 'name = "local"', "base_url = " + JSON.stringify(url + "/v1"), 'wire_api = "responses"'];
      mkdirSync(join(home, ".codex"));
      writeFileSync(join(home, ".codex/config.toml"), config.join("\n") + "\n");
      return { command: "codex", args: ["exec", "--skip-git-repo-check", "--dangerously-bypass-hook-trust", "-s", "danger-full-access", "go"] };
    },
  }));

const openCodeModel = (url) => ({ baseURL: url + "/v1", apiKey: "test" });

test("OpenCode 2", skipWithout("opencode", /v2\./), () =>
  drive("opencode", {
    shell: (command) => ({ name: "shell", input: { command } }),
    spawnStep: { name: "subagent", input: { agent: "general", description: "one", prompt: "do task-one" } },
    setup: ({ home, url }) => {
      writeJson(join(home, ".config/opencode/opencode.json"), {
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
        providers: { local: { package: "@opencode/ai/providers/openai-compatible", settings: openCodeModel(url), models: { m: { name: "m", capabilities: { tools: true, input: ["text"], output: ["text"] } } } } },
      });
      return { command: "opencode", args: ["run", "--standalone", "--auto", "-m", "local/m", "go"] };
    },
  }));

test("OpenCode 1", skipWithout("opencode", /^1\./), () =>
  drive("opencode", {
    shell: (command) => ({ name: "bash", input: { command, description: "step" } }),
    spawnStep: { name: "task", input: { subagent_type: "general", description: "one", prompt: "do task-one" } },
    setup: ({ home, url }) => {
      writeJson(join(home, ".config/opencode/opencode.json"), {
        permission: "allow",
        provider: { local: { npm: "@ai-sdk/openai-compatible", options: openCodeModel(url), models: { m: { name: "m", tool_call: true } } } },
      });
      return { command: "opencode", args: ["run", "-m", "local/m", "go"] };
    },
  }));
