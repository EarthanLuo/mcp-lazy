// Minimal stdio MCP fixture. Usage: node echo.mjs [method-log.jsonl]
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.argv[2];
// An empty file also witnesses a process launch before the first request.
if (log) appendFileSync(log, "");

const tools = [
  {
    name: "echo",
    description: "Return the supplied text without accessing any external system.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "empty_error",
    description: "Return a tool error with no content.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: "Parse error" } });
    continue;
  }
  const { id, method, params } = request ?? {};
  if (typeof method !== "string") continue;
  if (log) appendFileSync(log, `${JSON.stringify({ method, pid: process.pid })}\n`);
  if (id === undefined) continue;

  let result;
  let error;
  switch (method) {
    case "initialize":
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo-fixture", version: "1.0.0" } };
      break;
    case "ping": result = {}; break;
    case "tools/list": result = { tools }; break;
    case "tools/call": {
      const args = params?.arguments ?? {};
      if (params?.name === "echo" && typeof args.text === "string" && Object.keys(args).length === 1) {
        result = { content: [{ type: "text", text: `echo: ${args.text}` }] };
      } else if (params?.name === "empty_error" && Object.keys(args).length === 0) {
        result = { content: [], isError: true };
      } else {
        error = { code: -32602, message: "Unknown tool or invalid arguments" };
      }
      break;
    }
    default: error = { code: -32601, message: "Method not found" };
  }
  send(error ? { id, error } : { id, result });
}
