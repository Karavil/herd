import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Context } from "./context.ts";
import { claimFile } from "./files.ts";
import { findThreadFile, type Session } from "./session.ts";

type Nudge = "init" | "after_tool";

const CALLS_BEFORE_NUDGE = 5;

const isOn = (nudge: Nudge, mode: string): boolean => mode !== "off" && (mode === nudge || !["init", "after_tool"].includes(mode));

const claimNudge = (ctx: Context, nudge: Nudge): boolean => claimFile(findThreadFile(ctx, ctx.rootThreadId, nudge));

/** An agent that has had a board needs no hint about boards, also after it closes the board. */
export function skipNudges(ctx: Context): void {
  if (ctx.subagentPath !== undefined) return;
  claimNudge(ctx, "init");
  claimNudge(ctx, "after_tool");
}

/** The hint for the start of a thread that has no board. Once per root thread. */
export function nudgeAtStart(ctx: Context, { nudgeMode, command }: Session): string {
  if (ctx.subagentPath !== undefined || !isOn("init", nudgeMode) || !claimNudge(ctx, "init")) return "";
  return `For work with independent parts, rival causes, or a risky design, start parallel subagents early. For 3 or more writers, or any agents that hand work to each other, open a shared board before you start them, since siblings cannot message each other: run="$(${command} init --existing)", and give each agent that path, also on separate machines. Post pointers, never secrets.\n`;
}

/** Counts a tool call that works in the repository, and gives the hint when an agent has made several alone. Once per root thread. */
export function nudgeAfterWork(ctx: Context, { nudgeMode, command }: Session): string {
  if (ctx.subagentPath !== undefined || !isOn("after_tool", nudgeMode)) return "";
  if (existsSync(findThreadFile(ctx, ctx.rootThreadId, "after_tool"))) return "";
  // Hooks of parallel calls run at the same time. Each appends one byte, so none is lost, and the size is the count.
  const calls = findThreadFile(ctx, ctx.rootThreadId, "calls");
  appendFileSync(calls, ".");
  const count = statSync(calls).size;
  if (count < CALLS_BEFORE_NUDGE || hasHelper(ctx) || !claimNudge(ctx, "after_tool")) return "";
  return `${count} tool calls in this repository so far, with no board and no helpers on this machine. If the work has independent parts, rival causes, or needs a second look, open a shared board first, run="$(${command} init --existing)", and then start subagents and give each of them that path. Ignore this for a small edit.\n`;
}

function hasHelper({ rootThreadId, threadId }: Context): boolean {
  const agents = join(homedir(), ".herd/state/agents", rootThreadId);
  if (!existsSync(agents)) return false;
  const lines = readFileSync(agents, "utf8").split("\n").filter((line) => line.trim() !== "");
  return lines.some((line) => !line.split(",").includes(threadId));
}
