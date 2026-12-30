import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("..", import.meta.url));

/** HERD_TEST_BIN names another binary to test. */
export const BINARY = process.env.HERD_TEST_BIN ?? join(REPO, "build/herd-linux-x86_64");
if (!existsSync(BINARY)) throw new Error("There is no herd at " + BINARY + ". Build it, or set HERD_TEST_BIN.");

const binary = readFileSync(BINARY);
/** The files of a release, by path, as install.sh asks for them. */
export const RELEASE = {
  "/herd-linux-x86_64": binary,
  "/herd-linux-x86_64.sha256": createHash("sha256").update(binary).digest("hex") + "  herd-linux-x86_64\n",
};

export async function startRelease(files) {
  const server = createServer(({ url }, response) => (files[url] === undefined ? response.writeHead(404).end() : response.end(files[url])));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: "http://127.0.0.1:" + server.address().port, close: () => server.close() };
}

/** An empty home directory with herd in bin/, and an environment that has nothing else of this machine but PATH. */
export function makeHome() {
  const home = mkdtempSync(join(tmpdir(), "herd-test-"));
  after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const bin = join(home, "bin");
  mkdirSync(bin);
  cpSync(BINARY, join(bin, "herd"));
  chmodSync(join(bin, "herd"), 0o755);
  return { home, bin, env: { HOME: home, PATH: bin + ":" + process.env.PATH, SHELL: "/bin/bash", TERM: "dumb" } };
}

export function run(command, args, { input, env, cwd } = {}) {
  const result = spawnSync(command, args, { input, cwd, env, encoding: "utf8" });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Like run, but this process can answer requests while the command runs. */
export function runWhileServing(command, args, { env, cwd, timeout }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, timeout, stdio: ["ignore", "pipe", "pipe"] });
    const output = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"]) child[name].on("data", (chunk) => (output[name] += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, ...output }));
  });
}

/** Runs herd and returns what it prints. */
export function herd(env, ...args) {
  const { status, stdout, stderr } = run("herd", args, { env });
  if (status !== 0) throw new Error("herd " + args.join(" ") + ": " + stderr);
  return stdout.trim();
}
