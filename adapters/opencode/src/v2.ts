import { connectHerd } from "./herd.ts";

type Text = { type: "text"; text: string };
type Call = { tool: string; id: string; sessionID: string; codemode: boolean; input: unknown };
type Result = { output?: unknown; content?: string | object[] };
type Settled = Call & ({ status: "completed"; result: Result } | { status: "error"; error: { message: string } });
type Hook<Name, Event> = (name: Name, callback: (event: Event) => Promise<void> | void) => Promise<unknown>;
type Context = {
  session: {
    get(input: { sessionID: string }): Promise<{ parentID?: string }>;
    hook: Hook<"context", { sessionID: string; system: Text[] }>;
  };
  shell: { hook: Hook<"create.before", { command: string; env: Record<string, string | undefined> }> };
  tool: { hook: Hook<"execute.before", Call> & Hook<"execute.after", Settled> };
};

const toText = (text: string): Text => ({ type: "text", text });

function addText({ output, content, ...rest }: Result, text: string): Result {
  const shown = content ?? (typeof output === "string" ? output : JSON.stringify(output) ?? "");
  return { ...rest, output, content: [...(typeof shown === "string" ? [toText(shown)] : shown), toText(text)] };
}

export async function setup({ session, shell, tool }: Context): Promise<void> {
  const herd = connectHerd(async (sessionID) => (await session.get({ sessionID })).parentID);
  const shellCalls = new Map<string, Call>();

  await session.hook("context", async ({ sessionID, system }) => {
    const text = await herd.getStartText(sessionID);
    if (text) system.push(toText(text));
  });

  // The shell hook does not say which session starts the shell, so the oldest waiting call with the same command does.
  await tool.hook("execute.before", (call) => {
    if (call.tool === "shell") shellCalls.set(call.id, call);
  });
  await shell.hook("create.before", async ({ command, env }) => {
    for (const [id, { input, sessionID }] of shellCalls) {
      if ((input as { command?: string }).command !== command) continue;
      shellCalls.delete(id);
      return herd.setEnvironment(sessionID, env);
    }
  });

  await tool.hook("execute.after", async (event) => {
    shellCalls.delete(event.id);
    // The result of a call inside Code Mode goes to a program. The news then waits for the "execute" call around it.
    if (event.codemode) return;
    const text = await herd.getNews(event.sessionID);
    if (!text) return;
    if (event.status === "completed") event.result = addText(event.result, text);
    else event.error.message += "\n\n" + text;
  });
}
