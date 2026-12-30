import type { Context } from "./context.ts";
import { readLoginShell } from "./login-shell.ts";
import { nudgeAfterWork, nudgeAtStart, skipNudges } from "./nudge.ts";
import { installProgram, isHerd, isSupported, linkCommand } from "./program.ts";
import { isRepositoryWork, type ToolCall } from "./repository-work.ts";
import { findDriveRuns } from "./runs.ts";
import { getHerdDir, hasBoard, readSession, saveSession, type Session } from "./session.ts";

type Answer = { context: string } | undefined;

const giveContext = (context: string): Answer => (context === "" ? undefined : { context });

export async function startSession(source: "start" | "compact", ctx: Context): Promise<Answer> {
  const session = await openSession(ctx);
  if (session === undefined) return;
  await saveSession(ctx, session);
  if (session.program === "") return;
  let context = await syncBoard(ctx, getHerdDir(session), session.program, ["--session-start"]);
  if (session.command !== "herd") context += `Run herd as ${session.command} here, because your shell does not find it by name.\n`;
  if (hasBoard(getHerdDir(session), ctx.rootThreadId)) skipNudges(ctx);
  else if (source === "start") context += nudgeAtStart(ctx, session);
  return giveContext(context);
}

export async function finishToolCall(call: ToolCall, ctx: Context): Promise<Answer> {
  const session = readSession(ctx);
  const herdDir = session ? getHerdDir(session) : process.env.HERD_DIR ?? "";
  if (hasBoard(herdDir, ctx.rootThreadId)) {
    const program = isSupported() ? await installProgram(ctx) : session?.program;
    if (!program) return;
    skipNudges(ctx);
    return giveContext(await syncBoard(ctx, herdDir, program, []));
  }
  if (!session?.program || !isRepositoryWork(call, ctx.repoDir)) return;
  return giveContext(nudgeAfterWork(ctx, session));
}

/** Undefined on a machine that the packed program is not for and whose shell does not answer. */
async function openSession(ctx: Context): Promise<Session | undefined> {
  const shell = await readLoginShell(ctx.exec);
  if (shell === undefined) {
    if (isSupported()) throw new Error("herd: bash -lc gave no answer, so HERD_DIR is not known");
    return;
  }
  const chosen = process.env.HERD_DIR || shell.herdDir;
  const place = { herdDir: chosen || findDriveRuns(), isFound: !chosen };
  const nudgeMode = process.env.HERD_NUDGE_MODE || shell.nudgeMode;
  if (isSupported()) {
    const program = await installProgram(ctx);
    return { ...place, nudgeMode, program, command: await linkCommand(program, shell, ctx.exec) };
  }
  return { ...place, nudgeMode, program: (await isHerd(shell.herd, ctx.exec)) ? shell.herd : "", command: "herd" };
}

/** What the other agents have posted since the last call for this agent. The program keeps count. */
async function syncBoard(ctx: Context, herdDir: string, program: string, flags: string[]): Promise<string> {
  const agent = ["--root-thread", ctx.rootThreadId, "--thread", ctx.threadId];
  if (ctx.subagentPath !== undefined) agent.push("--subagent", ctx.subagentPath);
  const env = { ...process.env, HERD_DIR: herdDir };
  const { exitCode, stdout, stderr } = await ctx.exec(program, ["hook-sync", ...agent, ...flags], { env, timeoutMs: 10_000 });
  if (exitCode !== 0) throw new Error("herd hook-sync: " + stderr);
  return stdout;
}
