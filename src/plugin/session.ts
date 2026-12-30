import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "./context.ts";
import { replaceFile } from "./files.ts";
import { findRuns } from "./runs.ts";

/** What the start of a session finds out for the tool calls after it. */
export type Session = {
  /** HERD_DIR, or the place on Capy Drive, or empty when there is neither. */
  readonly herdDir: string;
  /** Whether herdDir is only what this start found. Each call then looks again, as the herd command does. */
  readonly isFound?: boolean;
  readonly nudgeMode: string;
  /** The herd program that hooks run, or empty when this machine has none. */
  readonly program: string;
  /** How the agent runs herd in its shell: by name, or by path when the name does not work there. */
  readonly command: string;
};

/** HERD_DIR for the herd program, or empty when that has to find the place. */
export const getHerdDir = ({ herdDir, isFound }: Pick<Session, "herdDir" | "isFound">): string => (isFound ? "" : herdDir);

/** A file of this plugin about one thread. */
export const findThreadFile = (ctx: Context, threadId: string, kind: string): string =>
  join(ctx.pluginDataDir, "threads", threadId + "." + kind);

export const saveSession = (ctx: Context, session: Session): Promise<void> =>
  replaceFile(findThreadFile(ctx, ctx.threadId, "json"), (temporary) => writeFileSync(temporary, JSON.stringify(session)));

/** Undefined when the plugin was added after the session started. */
export function readSession(ctx: Context): Session | undefined {
  try {
    return JSON.parse(readFileSync(findThreadFile(ctx, ctx.threadId, "json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

/** Most threads have no board, so a tool call in one only looks for the link here and starts no process. */
export function hasBoard(herdDir: string, rootThreadId: string): boolean {
  try {
    const link = join(herdDir || findRuns(rootThreadId), ".by-thread", rootThreadId);
    return statSync(link, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}
