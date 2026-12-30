import { randomUUID } from "node:crypto";
import type { Exec } from "./context.ts";

export type LoginShell = {
  readonly herdDir: string;
  readonly nudgeMode: string;
  /** Where the shell finds a herd program, or empty. */
  readonly herd: string;
  readonly path: string;
};

/**
 * What the agent's shell sees and a hook does not: Capy gives a project's environment only to login shells.
 * Returns undefined when the shell does not answer.
 */
export async function readLoginShell(exec: Exec): Promise<LoginShell | undefined> {
  // Profiles can print anything before and after, so the values stand between marks nobody else prints.
  const mark = "herd-" + randomUUID();
  const values = ['"${HERD_DIR-}"', '"${HERD_NUDGE_MODE-}"', '"$(type -P herd)"', '"$PATH"'];
  const script = "printf '" + mark + "%s' " + values.join(" ") + " " + mark;
  const { stdout } = await exec("bash", ["-lc", script], { timeoutMs: 20_000 });
  const parts = stdout.split(mark);
  if (parts.length !== values.length + 3) return;
  const [herdDir, nudgeMode, herd, path] = parts.slice(1);
  return { herdDir, nudgeMode, herd, path };
}
