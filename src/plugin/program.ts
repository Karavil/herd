import { mkdirSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Context, Exec } from "./context.ts";
import { replaceFile } from "./files.ts";
import type { LoginShell } from "./login-shell.ts";
import { HASH, readProgram, SIZE } from "./program.generated.ts";

/** Whether the packed program is for this machine. */
export const isSupported = (): boolean => process.platform === "linux" && process.arch === "x64";

function isInstalled(path: string): boolean {
  const file = statSync(path, { throwIfNoEntry: false });
  return file !== undefined && file.isFile() && file.size === SIZE && (file.mode & 0o100) !== 0;
}

/** Returns the path of the packed program, and unpacks it on the first call. Throws when it does not start. */
export async function installProgram({ pluginDataDir, exec }: Context): Promise<string> {
  const path = join(pluginDataDir, "herd-plugin-" + HASH);
  if (isInstalled(path)) return path;
  const { brotliDecompressSync } = await import("node:zlib");
  await replaceFile(path, async (temporary) => {
    writeFileSync(temporary, brotliDecompressSync(Buffer.from(readProgram(), "base64")), { mode: 0o700 });
    const { exitCode, stderr } = await exec(temporary, ["--version"], { timeoutMs: 10_000 });
    if (exitCode !== 0) throw new Error("herd does not start on this machine: " + stderr);
  });
  return path;
}

/** Other programs are called herd too, such as Laravel Herd. */
export async function isHerd(path: string, exec: Exec): Promise<boolean> {
  if (path === "") return false;
  const { exitCode, stdout } = await exec(path, ["--version"], { timeoutMs: 10_000 });
  return exitCode === 0 && /^herd \d+\.\d+\.\d+\s*$/.test(stdout);
}

/** Makes `herd` run `program` in the agent's shell when that has no herd. Returns what the agent has to type. */
export async function linkCommand(program: string, shell: LoginShell, exec: Exec): Promise<string> {
  const link = join(homedir(), ".local/bin/herd");
  const isLinked = await linkProgram(link, program, shell.herd === "");
  const isFound = shell.herd === "" ? isLinked && shell.path.split(":").includes(dirname(link)) : await isHerd(shell.herd, exec);
  if (isFound) return "herd";
  return isLinked ? link : program;
}

/** Whether `link` leads to `program` now. Leaves alone what this plugin did not make. */
async function linkProgram(link: string, program: string, mayCreate: boolean): Promise<boolean> {
  try {
    if (/\/herd-plugin-[0-9a-f]{12}$/.test(readLink(link))) {
      if (readLink(link) !== program) await replaceFile(link, (temporary) => symlinkSync(program, temporary));
    } else if (mayCreate) {
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(program, link);
    }
  } catch {
    // Another agent can have made the link just now. Without one, the agent gets the program's full path.
  }
  return readLink(link) === program;
}

/** Empty when there is no link at `path`. */
function readLink(path: string): string {
  try {
    return readlinkSync(path);
  } catch {
    return "";
  }
}
