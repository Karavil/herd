/** The parts of Capy's hook context that this plugin uses. */
export type Exec = (
  command: string,
  args?: string[],
  options?: { env?: Record<string, string | undefined>; timeoutMs?: number },
) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

export type Context = {
  readonly repoDir: string;
  readonly threadId: string;
  readonly rootThreadId: string;
  readonly subagentPath?: string;
  readonly pluginDataDir: string;
  readonly exec: Exec;
};
