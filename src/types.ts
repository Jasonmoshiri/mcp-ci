// Shapes shared across mcp-ci. Plain data only, so every module can be type-stripped by Node.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// A JSON Schema document. Kept loose on purpose: servers send whatever draft they like.
// deno-lint-ignore no-explicit-any
export type Schema = boolean | { [key: string]: any };

export interface Annotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface Tool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Schema;
  outputSchema?: Schema;
  annotations?: Annotations;
}

export interface Content {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface ToolResult {
  content?: Content[];
  structuredContent?: Json;
  isError?: boolean;
}

// What a tools/call came back with: a result (which may itself be a tool error), or a JSON-RPC error.
export type Outcome =
  | { ok: true; result: ToolResult }
  | { ok: false; code: number; message: string };

export interface RecordedCall {
  tool: string;
  arguments: { [key: string]: Json };
  outcome?: Outcome;
  ms?: number;
  at?: string;
}

export interface Snapshot {
  server?: { name?: string; version?: string };
  protocolVersion?: string;
  tools: Tool[];
}
