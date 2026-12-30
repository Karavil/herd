import { connectHerd } from "./herd.ts";

type Client = { session: { get(input: { path: { id: string } }): Promise<{ data?: { parentID?: string } }> } };

export async function server({ client }: { client: Client }) {
  const herd = connectHerd(async (id) => {
    const { data } = await client.session.get({ path: { id } });
    if (!data) throw new Error("OpenCode does not know the session " + id);
    return data.parentID;
  });
  return {
    "experimental.chat.system.transform": async ({ sessionID }: { sessionID?: string }, output: { system: string[] }) => {
      const text = sessionID && (await herd.getStartText(sessionID));
      if (text) output.system.push(text);
    },
    "shell.env": async ({ sessionID }: { sessionID?: string }, { env }: { env: Record<string, string> }) => {
      if (sessionID) await herd.setEnvironment(sessionID, env);
    },
    "tool.execute.after": async ({ sessionID }: { sessionID: string }, output: { output?: string; content?: object[] }) => {
      const text = await herd.getNews(sessionID);
      if (!text) return;
      // The result of an MCP tool has "content", any other result has "output".
      if (Array.isArray(output.content)) output.content.push({ type: "text", text });
      else output.output = output.output ? output.output + "\n\n" + text : text;
    },
  };
}
