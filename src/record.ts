// Sit between an MCP client and a stdio server, pass every byte through unchanged, and append each
// tools/call (tool, arguments, what came back, how long it took) to a JSON Lines file.
//
// Put it in front of a staging or test server in your client's config:
//   "command": "npx", "args": ["mcp-ci", "record", "--out", "calls.jsonl", "--", "node", "server.js"]

import { Buffer } from "node:buffer";
import { appendFileSync } from "node:fs";
import process from "node:process";
import { StringDecoder } from "node:string_decoder";
import { startProcess } from "./client.ts";
import type { Json, Outcome, RecordedCall, ToolResult } from "./types.ts";

export interface RecordOptions {
  out: string;
  results: boolean; // keep what each call returned (needed to replay without the old version running)
}

type Message = { [k: string]: Json };

function lines(state: { buffer: string }, chunk: string, each: (m: Message) => void) {
  state.buffer += chunk;
  let cut: number;
  while ((cut = state.buffer.indexOf("\n")) >= 0) {
    const line = state.buffer.slice(0, cut).trim();
    state.buffer = state.buffer.slice(cut + 1);
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      for (const m of Array.isArray(parsed) ? parsed : [parsed]) if (m && typeof m === "object") each(m);
    } catch { /* not JSON-RPC: passed through, not recorded */ }
  }
}

export function record(command: string[], options: RecordOptions): Promise<number> {
  const child = startProcess(command);
  const open = new Map<string, { tool: string; arguments: { [k: string]: Json }; started: number }>();
  const up = { buffer: "" }, down = { buffer: "" };
  const upText = new StringDecoder("utf8"), downText = new StringDecoder("utf8");

  const fromClient = (m: Message) => {
    if (m.method !== "tools/call" || m.id === undefined || m.id === null) return;
    const params = (m.params ?? {}) as { name?: string; arguments?: { [k: string]: Json } };
    if (typeof params.name !== "string") return;
    open.set(JSON.stringify(m.id), { tool: params.name, arguments: params.arguments ?? {}, started: performance.now() });
  };
  const fromServer = (m: Message) => {
    if (m.method !== undefined || m.id === undefined) return;
    const key = JSON.stringify(m.id);
    const call = open.get(key);
    if (!call) return;
    open.delete(key);
    const error = m.error as { code?: number; message?: string } | undefined;
    const outcome: Outcome = error
      ? { ok: false, code: Number(error.code ?? -32603), message: String(error.message ?? "") }
      : { ok: true, result: (m.result ?? {}) as ToolResult };
    const entry: RecordedCall = {
      tool: call.tool,
      arguments: call.arguments,
      ...(options.results ? { outcome } : {}),
      ms: Math.round(performance.now() - call.started),
      at: new Date().toISOString(),
    };
    appendFileSync(options.out, JSON.stringify(entry) + "\n");
  };

  process.stdin.on("data", (chunk: Buffer) => {
    child.stdin.write(chunk);
    lines(up, upText.write(chunk), fromClient);
  });
  process.stdin.on("end", () => child.stdin.end());
  child.stdin.on("error", () => {});
  child.stdout.on("data", (chunk: Buffer) => {
    process.stdout.write(chunk);
    lines(down, downText.write(chunk), fromServer);
  });
  child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
  return new Promise((resolve) => {
    child.on("error", (err) => {
      process.stderr.write(`mcp-ci record: could not start the server: ${err.message}\n`);
      resolve(2);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}
