// The smallest MCP stdio server the benchmark needs: initialize, ping, paged tools/list, tools/call.
// Arguments are checked against each tool's schema (or a looser one the server really enforces), and
// mistakes come back as tool errors, as the MCP specification asks.

import process from "node:process";
import { StringDecoder } from "node:string_decoder";
import { validate } from "../src/schema.ts";
import type { Json, Schema, Tool, ToolResult } from "../src/types.ts";

export interface ToolDef {
  tool: Tool;
  enforced?: Schema; // what the server actually checks, when it is looser than what it advertises
  handle: (args: { [k: string]: Json }) => ToolResult;
}

const PAGE = 4; // small pages, so clients have to follow nextCursor

export function json(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export function fail(message: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

export function serve(name: string, version: string, defs: ToolDef[]) {
  const byName = new Map(defs.map((d) => [d.tool.name, d]));
  const send = (m: object) => process.stdout.write(JSON.stringify(m) + "\n");
  const answer = (m: { [k: string]: Json }) => {
    const id = m.id;
    if (id === undefined || id === null || typeof m.method !== "string") return; // notifications, replies
    const params = (m.params ?? {}) as { [k: string]: Json };
    switch (m.method) {
      case "initialize":
        return send({ jsonrpc: "2.0", id, result: {
          protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name, version },
        } });
      case "ping":
        return send({ jsonrpc: "2.0", id, result: {} });
      case "tools/list": {
        const start = Number(params.cursor ?? 0);
        const page = defs.slice(start, start + PAGE).map((d) => d.tool);
        const next = start + PAGE < defs.length ? String(start + PAGE) : undefined;
        return send({ jsonrpc: "2.0", id, result: { tools: page, ...(next ? { nextCursor: next } : {}) } });
      }
      case "tools/call": {
        const def = byName.get(String(params.name));
        if (!def) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${params.name}` } });
        const args = (params.arguments ?? {}) as { [k: string]: Json };
        const problems = validate(def.enforced ?? def.tool.inputSchema, args);
        if (problems.length) {
          return send({ jsonrpc: "2.0", id, result: fail(`Invalid arguments: ${problems.map((p) => `${p.path || "arguments"}: ${p.message}`).join("; ")}`) });
        }
        try {
          return send({ jsonrpc: "2.0", id, result: def.handle(args) });
        } catch (err) {
          // An unguarded handler: the crash surfaces as a JSON-RPC internal error.
          return send({ jsonrpc: "2.0", id, error: { code: -32603, message: `Internal error: ${(err as Error).message}` } });
        }
      }
      default:
        return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${m.method}` } });
    }
  };
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  process.stdin.on("data", (chunk) => {
    buffer += decoder.write(chunk);
    let cut: number;
    while ((cut = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      if (!line) continue;
      try {
        answer(JSON.parse(line));
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
