import { createServer } from "node:http";

/**
 * A model on localhost that follows a script: one tool call for each request, and
 * then the text "done". It speaks the Anthropic Messages, OpenAI Responses and
 * OpenAI Chat Completions protocols and records what each client sends.
 *
 * A conversation is the one of the first script whose name is in a message of the
 * user, so a subagent whose prompt holds "task-one" follows scripts["task-one"].
 * Every other conversation follows scripts.parent. A step is a tool call, or a
 * function that gets the text of the request and returns one.
 *
 * @typedef {{ name: string, namespace?: string, input: object }} Step
 * @param {Record<string, (Step | ((request: string) => Step | Promise<Step>))[]>} scripts
 */
export async function startModel(scripts) {
  const requests = Object.fromEntries(Object.keys(scripts).map((name) => [name, []]));
  let calls = 0;
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    if (request.method !== "POST" || request.url.includes("count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end('{"data":[],"models":[],"input_tokens":1}');
    }
    const body = JSON.parse(text);
    let step;
    if ((body.tools ?? []).length > 0) {
      const asked = getUserText(body);
      const name = Object.keys(scripts).find((key) => asked.includes(key)) ?? "parent";
      requests[name].push(body);
      step = scripts[name][getToolResults(body).length];
      if (typeof step === "function") step = await step(text);
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of getProtocol(request.url)(body.model, step, "call_" + ++calls)) {
      if (event.type) response.write("event: " + event.type + "\n");
      response.write("data: " + JSON.stringify(event) + "\n\n");
    }
    response.end(request.url.includes("/chat/") ? "data: [DONE]\n\n" : "");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: "http://127.0.0.1:" + server.address().port,
    close: () => server.closeAllConnections() ?? server.close(),
    /** Every request of a conversation, as JSON text. */
    getRequests: (name) => requests[name].map((body) => JSON.stringify(body)),
  };
}

function getUserText({ messages = [], input = [] }) {
  const all = [...messages, ...(Array.isArray(input) ? input : [])];
  return JSON.stringify(all.filter(({ role }) => role === "user").map(({ content }) => (Array.isArray(content) ? content.filter(({ type }) => type !== "tool_result") : content)));
}

function getToolResults({ messages = [], input = [] }) {
  const inMessages = messages.flatMap((message) => {
    if (message.role === "tool") return [message.content];
    if (!Array.isArray(message.content)) return [];
    return message.content.filter((block) => block.type === "tool_result").map((block) => block.content);
  });
  const inInput = Array.isArray(input) ? input.filter((item) => /_output$/.test(item.type)).map((item) => item.output) : [];
  return [...inMessages, ...inInput];
}

const getProtocol = (url) => (url.includes("/messages") ? streamMessages : url.includes("/responses") ? streamResponses : streamChat);

function streamMessages(model, step, id) {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const message = { id: "msg_" + id, type: "message", role: "assistant", model, content: [], stop_reason: null, usage };
  const block = step ? { type: "tool_use", id: "toolu_" + id, name: step.name, input: {} } : { type: "text", text: "" };
  const delta = step ? { type: "input_json_delta", partial_json: JSON.stringify(step.input) } : { type: "text_delta", text: "done" };
  return [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: step ? "tool_use" : "end_turn", stop_sequence: null }, usage },
    { type: "message_stop" },
  ];
}

function streamResponses(model, step, id) {
  const call = step && { type: "function_call", id: "fc_" + id, call_id: id, name: step.name, namespace: step.namespace, arguments: JSON.stringify(step.input), status: "completed" };
  const text = { type: "output_text", text: "done", annotations: [] };
  const item = call ?? { type: "message", id: "msg_" + id, role: "assistant", status: "completed", content: [text] };
  const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };
  const response = { id: "resp_" + id, object: "response", model, usage };
  return [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...response, status: "completed", output: [item] } },
  ];
}

function streamChat(model, step, id) {
  const chunk = { id, object: "chat.completion.chunk", created: 1, model };
  const call = step && { index: 0, id, type: "function", function: { name: step.name, arguments: JSON.stringify(step.input) } };
  const delta = { role: "assistant", ...(call ? { tool_calls: [call] } : { content: "done" }) };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  return [
    { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: step ? "tool_calls" : "stop" }], usage },
  ];
}
