// A small MCP client for the stdio transport: newline-delimited JSON-RPC 2.0 over a child process.
// It does only what mcp-ci needs: initialize, list tools (with paging) and call tools.

import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import process from "node:process";
import type { Json, Outcome, Tool, ToolResult } from "./types.ts";

export const PROTOCOL_VERSION = "2025-11-25";
const CLIENT_INFO = { name: "mcp-ci", version: "0.1.0" };

export class ConnectError extends Error {}

export class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// Split a command line into arguments. Double or single quotes group words; backslashes are kept as
// written, so Windows paths survive.
export function splitCommand(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote = "";
  let started = false;
  for (const ch of command.trim()) {
    if (quote) {
      if (ch === quote) quote = "";
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || current) out.push(current);
      current = "";
      started = false;
    } else {
      current += ch;
    }
  }
  if (quote) throw new ConnectError(`unclosed quote in command: ${command}`);
  if (started || current) out.push(current);
  if (!out.length) throw new ConnectError("empty server command");
  return out;
}

// npm, npx and other .cmd launchers can only be started through the shell on Windows.
function needsShell(program: string): boolean {
  return process.platform === "win32" && (/\.(cmd|bat)$/i.test(program) ||
    ["npx", "npm", "pnpm", "yarn", "bunx", "uvx"].includes(program.toLowerCase()));
}

export function startProcess(command: string | string[], cwd?: string): ChildProcessWithoutNullStreams {
  const argv = typeof command === "string" ? splitCommand(command) : command;
  if (needsShell(argv[0])) {
    const line = typeof command === "string" ? command : argv.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
    return spawn(line, { cwd, shell: true, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  }
  return spawn(argv[0], argv.slice(1), { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

interface Pending {
  resolve: (value: Json) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ConnectOptions {
  cwd?: string;
  timeoutMs?: number;
}

export class McpClient {
  label: string;
  child: ChildProcessWithoutNullStreams;
  serverInfo: { name?: string; version?: string } = {};
  protocolVersion = "";
  private buffer = "";
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private stderr: string[] = [];
  private exited: string | null = null;

  private constructor(label: string, child: ChildProcessWithoutNullStreams) {
    this.label = label;
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.stderr.push(chunk);
      if (this.stderr.length > 50) this.stderr.shift();
    });
    child.stdin.on("error", () => {}); // a server that exits early closes the pipe; the exit handler reports it
    child.on("error", (err) => this.fail(`could not start: ${err.message}`));
    child.on("exit", (code, signal) => this.fail(`exited (${signal ?? `code ${code}`})`));
  }

  static async connect(command: string, options: ConnectOptions = {}): Promise<McpClient> {
    const client = new McpClient(command, startProcess(command, options.cwd));
    try {
      const init = await client.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      }, options.timeoutMs ?? 20_000) as { [k: string]: Json };
      client.protocolVersion = String(init.protocolVersion ?? "");
      const info = (init.serverInfo ?? {}) as { name?: string; version?: string };
      client.serverInfo = { name: info.name, version: info.version };
      client.notify("notifications/initialized", {});
      return client;
    } catch (err) {
      await client.close();
      throw new ConnectError(`${command}: ${(err as Error).message}${client.stderrTail()}`);
    }
  }

  stderrTail(): string {
    const text = this.stderr.join("").trim();
    return text ? `\n  server said: ${text.slice(-600)}` : "";
  }

  private fail(why: string) {
    if (this.exited) return;
    this.exited = why;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new ConnectError(`server ${why}`));
      this.pending.delete(id);
    }
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message: { [k: string]: Json };
      try {
        message = JSON.parse(line);
      } catch {
        continue; // stray logging on stdout; not protocol
      }
      this.onMessage(message);
    }
  }

  private onMessage(message: { [k: string]: Json }) {
    const id = message.id;
    if (typeof message.method === "string") {
      // A request from the server (ping, roots, sampling...). Answer so it never hangs.
      if (id !== undefined && id !== null) {
        const reply = message.method === "ping"
          ? { jsonrpc: "2.0", id, result: {} }
          : { jsonrpc: "2.0", id, error: { code: -32601, message: "mcp-ci does not support this request" } };
        this.write(reply);
      }
      return;
    }
    if (typeof id !== "number") return;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    const error = message.error as { code?: number; message?: string } | undefined;
    if (error) p.reject(new RpcError(Number(error.code ?? -32603), String(error.message ?? "error")));
    else p.resolve(message.result ?? null);
  }

  private write(message: object) {
    if (this.exited) throw new ConnectError(`server ${this.exited}`);
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  request(method: string, params: object, timeoutMs = 30_000): Promise<Json> {
    return new Promise((resolve, reject) => {
      if (this.exited) return reject(new ConnectError(`server ${this.exited}`));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ConnectError(`no answer to ${method} within ${timeoutMs / 1000} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method: string, params: object) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  async listTools(): Promise<Tool[]> {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const result = await this.request("tools/list", cursor ? { cursor } : {}) as { tools?: Tool[]; nextCursor?: string };
      tools.push(...(result.tools ?? []));
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return tools;
  }

  async callTool(name: string, args: { [k: string]: Json }, timeoutMs = 30_000): Promise<Outcome> {
    try {
      const result = await this.request("tools/call", { name, arguments: args }, timeoutMs);
      return { ok: true, result: (result ?? {}) as ToolResult };
    } catch (err) {
      if (err instanceof RpcError) return { ok: false, code: err.code, message: err.message };
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.exited) return;
    const done = new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
    try {
      this.child.stdin.end();
    } catch { /* already closed */ }
    const timer = setTimeout(() => this.child.kill(), 2_000);
    await done;
    clearTimeout(timer);
  }
}
