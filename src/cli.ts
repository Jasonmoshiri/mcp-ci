// mcp-ci command line.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { parseArgs } from "node:util";
import { runCheck, shouldFail } from "./check.ts";
import type { FailOn } from "./check.ts";
import { ConnectError, McpClient } from "./client.ts";
import { CommentError, postComment } from "./github.ts";
import { approxTokens, lintTools } from "./lint.ts";
import { record } from "./record.ts";
import { json, markdown, text } from "./report.ts";
import type { RecordedCall, Snapshot, Tool } from "./types.ts";

export const VERSION = "0.1.0";

const HELP = `mcp-ci ${VERSION}: check an MCP server change against the calls clients really make

  mcp-ci snapshot --server "<command>" [--out mcp-tools.json]
      Save the server's tool list, to compare later versions with.

  mcp-ci record [--out calls.jsonl] [--no-results] -- <server command...>
      Run the server behind a pass-through proxy and record every tool call.

  mcp-ci check (--server "<command>" | --tools <file>)
               (--baseline <file> | --baseline-server "<command>")
               [--calls calls.jsonl] [--fail-on used|breaking|never]
               [--markdown report.md] [--json report.json]
               [--replay-also tool,tool] [--no-replay] [--no-noise]
               [--max-per-tool 200] [--timeout 30] [--before-label x] [--after-label y]
      Compare two versions. Calls of read-only tools are replayed on both; the rest are checked
      against the new schema. Exit code 1 when the check fails (see --fail-on), 2 on errors.

  mcp-ci lint (--server "<command>" | --tools <file>)
      Check the descriptions a model reads.

  mcp-ci comment --file report.md
      Post the report on the pull request (in GitHub Actions), updating mcp-ci's earlier comment.
`;

class UsageError extends Error {}

function readJson(path: string): unknown {
  if (!existsSync(path)) throw new UsageError(`no such file: ${path}`);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new UsageError(`${path} is not valid JSON: ${(err as Error).message}`);
  }
}

function readTools(path: string): Tool[] {
  const data = readJson(path) as Snapshot | Tool[];
  const tools = Array.isArray(data) ? data : data.tools;
  if (!Array.isArray(tools) || tools.some((t) => typeof t?.name !== "string")) {
    throw new UsageError(`${path} has no tool list (expected the output of mcp-ci snapshot)`);
  }
  return tools;
}

export function readCalls(path: string): RecordedCall[] {
  if (!existsSync(path)) throw new UsageError(`no such file: ${path}`);
  const calls: RecordedCall[] = [];
  readFileSync(path, "utf8").split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    let entry: RecordedCall;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new UsageError(`${path} line ${i + 1} is not JSON`);
    }
    if (typeof entry?.tool !== "string") throw new UsageError(`${path} line ${i + 1} has no "tool"`);
    calls.push({ ...entry, arguments: entry.arguments ?? {} });
  });
  return calls;
}

function snapshotOf(client: McpClient, tools: Tool[]): Snapshot {
  return {
    server: client.serverInfo,
    protocolVersion: client.protocolVersion,
    tools: [...tools].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function short(command: string): string {
  return command.length > 48 ? command.slice(0, 45) + "..." : command;
}

async function cmdSnapshot(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { server: { type: "string" }, out: { type: "string", default: "mcp-tools.json" } } });
  if (!values.server) throw new UsageError("snapshot needs --server");
  const client = await McpClient.connect(values.server);
  try {
    const tools = await client.listTools();
    writeFileSync(values.out!, JSON.stringify(snapshotOf(client, tools), null, 2) + "\n");
    process.stdout.write(`${tools.length} tools from ${client.serverInfo.name ?? "the server"} ${client.serverInfo.version ?? ""}`.trimEnd() +
      `, ≈${approxTokens(tools).toLocaleString("en-US")} tokens; wrote ${values.out}\n`);
  } finally {
    await client.close();
  }
  return 0;
}

async function cmdRecord(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { out: { type: "string", default: "calls.jsonl" }, "no-results": { type: "boolean", default: false } },
  });
  if (!positionals.length) throw new UsageError("record needs the server command after --");
  return await record(positionals, { out: values.out!, results: !values["no-results"] });
}

async function cmdCheck(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      server: { type: "string" },
      tools: { type: "string" },
      baseline: { type: "string" },
      "baseline-server": { type: "string" },
      calls: { type: "string" },
      "fail-on": { type: "string", default: "used" },
      markdown: { type: "string" },
      json: { type: "string" },
      "replay-also": { type: "string", default: "" },
      "no-replay": { type: "boolean", default: false },
      "no-noise": { type: "boolean", default: false },
      "max-per-tool": { type: "string", default: "200" },
      timeout: { type: "string", default: "30" },
      "before-label": { type: "string" },
      "after-label": { type: "string" },
      quiet: { type: "boolean", default: false },
    },
  });
  const failOn = values["fail-on"] as FailOn;
  if (!["used", "breaking", "never"].includes(failOn)) throw new UsageError("--fail-on must be used, breaking or never");
  if (!values.server === !values.tools) throw new UsageError("check needs one of --server or --tools");
  if (!values.baseline === !values["baseline-server"]) throw new UsageError("check needs one of --baseline or --baseline-server");
  const maxPerTool = Number(values["max-per-tool"]), timeout = Number(values.timeout);
  if (!(maxPerTool > 0) || !(timeout > 0)) throw new UsageError("--max-per-tool and --timeout must be positive numbers");

  const calls = values.calls ? readCalls(values.calls) : [];
  let oldClient: McpClient | null = null, newClient: McpClient | null = null;
  try {
    let oldTools: Tool[], newTools: Tool[];
    if (values["baseline-server"]) {
      oldClient = await McpClient.connect(values["baseline-server"]);
      oldTools = await oldClient.listTools();
    } else {
      oldTools = readTools(values.baseline!);
    }
    if (values.server) {
      newClient = await McpClient.connect(values.server);
      newTools = await newClient.listTools();
    } else {
      newTools = readTools(values.tools!);
    }
    const report = await runCheck({
      oldTools, newTools, calls, oldClient, newClient,
      oldLabel: values["before-label"] ?? short(values.baseline ?? values["baseline-server"]!),
      newLabel: values["after-label"] ?? short(values.tools ?? values.server!),
      replay: {
        enabled: !values["no-replay"],
        also: values["replay-also"]!.split(",").map((s) => s.trim()).filter(Boolean),
        maxPerTool,
        timeoutMs: timeout * 1000,
        noise: !values["no-noise"],
      },
    });
    if (values.markdown) writeFileSync(values.markdown, markdown(report));
    if (values.json) writeFileSync(values.json, json(report));
    if (!values.quiet) process.stdout.write(text(report));
    return shouldFail(report, failOn) ? 1 : 0;
  } finally {
    await Promise.all([oldClient?.close(), newClient?.close()]);
  }
}

async function cmdLint(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { server: { type: "string" }, tools: { type: "string" } } });
  if (!values.server === !values.tools) throw new UsageError("lint needs one of --server or --tools");
  let tools: Tool[];
  if (values.server) {
    const client = await McpClient.connect(values.server);
    try {
      tools = await client.listTools();
    } finally {
      await client.close();
    }
  } else {
    tools = readTools(values.tools!);
  }
  const issues = lintTools(tools);
  for (const i of issues) process.stdout.write(`${i.level.padEnd(8)} ${i.tool}: ${i.message.replace(/`/g, "")}\n`);
  process.stdout.write(`${tools.length} tools, ≈${approxTokens(tools).toLocaleString("en-US")} tokens, ${issues.length} issue(s)\n`);
  return issues.some((i) => i.level === "review") ? 1 : 0;
}

async function cmdComment(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { file: { type: "string" } } });
  if (!values.file) throw new UsageError("comment needs --file");
  if (!existsSync(values.file)) throw new UsageError(`no such file: ${values.file}`);
  const how = await postComment(readFileSync(values.file, "utf8"));
  process.stdout.write(`${how} the pull request comment\n`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "snapshot": return await cmdSnapshot(rest);
      case "record": return await cmdRecord(rest);
      case "check": return await cmdCheck(rest);
      case "lint": return await cmdLint(rest);
      case "comment": return await cmdComment(rest);
      case "--version": case "-v":
        process.stdout.write(`mcp-ci ${VERSION}\n`);
        return 0;
      case undefined: case "help": case "--help": case "-h":
        process.stdout.write(HELP);
        return command ? 0 : 2;
      default:
        throw new UsageError(`unknown command ${command}; see mcp-ci --help`);
    }
  } catch (err) {
    if (err instanceof UsageError || err instanceof ConnectError || err instanceof CommentError ||
      (err as { code?: string }).code?.startsWith?.("ERR_PARSE_ARGS")) {
      process.stderr.write(`mcp-ci: ${(err as Error).message}\n`);
      return 2;
    }
    throw err;
  }
}

if (import.meta.main ?? process.argv[1]?.replace(/\\/g, "/").endsWith("/cli.ts")) {
  process.exitCode = await main(process.argv.slice(2));
}
