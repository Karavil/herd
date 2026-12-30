import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Agent = { root: string; name: string };

/** The herd side of the plugin. A failure of herd is never a failure of the agent, so nothing here throws. */
export function connectHerd(getParentID: (sessionID: string) => Promise<string | undefined>) {
  const agents = new Map<string, Promise<Agent>>();
  const starts = new Map<string, Promise<string>>();

  async function findAgent(sessionID: string): Promise<Agent> {
    let root = sessionID;
    for (let parent = await getParentID(root); parent; parent = await getParentID(root)) root = parent;
    return { root, name: root === sessionID ? "parent" : "sub:" + sessionID };
  }

  function getAgent(sessionID: string): Promise<Agent> {
    const known = agents.get(sessionID);
    if (known) return known;
    const agent = findAgent(sessionID);
    agents.set(sessionID, agent);
    agent.catch(() => agents.delete(sessionID));
    return agent;
  }

  async function sync(sessionID: string, ...flags: string[]): Promise<string> {
    const { root } = await getAgent(sessionID);
    const subagent = root === sessionID ? [] : ["--subagent", sessionID];
    const args = ["hook-sync", "--root-thread", root, "--thread", sessionID, ...subagent, ...flags];
    return new Promise((resolve) => {
      execFile("herd", args, { timeout: 10_000 }, (error, stdout) => resolve(error ? "" : stdout.trim()));
    });
  }

  return {
    /** The text for the system prompt. It stays the same for a session, which keeps the prompt cache valid. */
    getStartText(sessionID: string): Promise<string> {
      const known = starts.get(sessionID);
      if (known) return known;
      const text = sync(sessionID, "--session-start").catch(() => "");
      starts.set(sessionID, text);
      return text;
    },

    /** The new posts for a session. Without an open board, this starts no process. */
    async getNews(sessionID: string): Promise<string> {
      try {
        const { root } = await getAgent(sessionID);
        const runs = process.env.HERD_DIR || join(homedir(), ".herd/runs");
        return existsSync(join(runs, ".by-thread", root)) ? await sync(sessionID) : "";
      } catch {
        return "";
      }
    },

    /** Tells the herd commands in a shell which agent runs them. */
    async setEnvironment(sessionID: string, env: Record<string, string | undefined>): Promise<void> {
      try {
        const { root, name } = await getAgent(sessionID);
        env.HERD_THREAD = root;
        env.HERD_AGENT = name + "," + sessionID;
      } catch {}
    },
  };
}
