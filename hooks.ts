import { definePlugin } from "@capy/plugin-sdk";
import { finishToolCall, startSession } from "./src/plugin/events.ts";

export default definePlugin({
  name: "herd",
  hooks: {
    sessionStart: {
      id: "join-board",
      description: "Make the herd command available, tell it which agent and thread run on this machine, and give the agent what is on its board",
      timeoutSeconds: 45,
      run: (event, ctx) => startSession(event.source, ctx),
    },
    afterTool: {
      id: "give-news",
      description: "Give the agent what the other agents of its thread have posted to their board since its last tool call, or suggest a board once when it works alone",
      match: ["bash", "edit", "write", "apply_patch", "read"],
      run: (event, ctx) => finishToolCall(event, ctx),
    },
  },
});
