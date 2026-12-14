// Run real processes: the made-up tickets server, the recording proxy, and the command line.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runCheck } from "../src/check.ts";
import { ConnectError, McpClient } from "../src/client.ts";
import { postComment } from "../src/github.ts";
import { MARKER } from "../src/report.ts";
import type { RecordedCall } from "../src/types.ts";
import { recordTraffic, server } from "../bench/run.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "src", "cli.ts");
const NODE = process.execPath;

function cli(args: string[], env: { [k: string]: string } = {}) {
  const r = spawnSync(NODE, [CLI, ...args], { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

let dir = "";
let calls = "";

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "mcp-ci-test-"));
  calls = join(dir, "calls.jsonl");
  await recordTraffic(calls, 80, 5);
});

after(() => rmSync(dir, { recursive: true, force: true }));

describe("the client", () => {
  it("follows paged tool lists", async () => {
    const c = await McpClient.connect(server("base"));
    try {
      assert.equal((await c.listTools()).length, 8);
      assert.deepEqual(c.serverInfo, { name: "tickets", version: "1.0.0" });
    } finally {
      await c.close();
    }
  });

  it("says why a server could not start", async () => {
    await assert.rejects(McpClient.connect(`"${NODE}" -e "process.exit(3)"`), (err: Error) => err instanceof ConnectError && /exited/.test(err.message));
  });
});

describe("recording", () => {
  it("writes one line per tool call, with what came back", () => {
    const lines = readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as RecordedCall);
    assert.equal(lines.length, 80);
    assert.ok(lines.every((l) => typeof l.tool === "string" && l.arguments && l.outcome && typeof l.ms === "number"));
    assert.ok(lines.some((l) => l.outcome?.ok && l.outcome.result.isError), "unknown ids come back as tool errors");
  });
});

describe("check", () => {
  it("finds a renamed result field by replaying, and ignores the noise", async () => {
    const [a, b] = await Promise.all([McpClient.connect(server("base")), McpClient.connect(server("result-field-renamed"))]);
    try {
      const recorded = readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as RecordedCall);
      const report = await runCheck({
        oldTools: await a.listTools(), newTools: await b.listTools(), calls: recorded, oldClient: a, newClient: b,
        oldLabel: "1.0.0", newLabel: "1.1.0", replay: { enabled: true, also: [], maxPerTool: 1000, timeoutMs: 10_000, noise: true },
      });
      const rename = report.breaks.find((x) => x.tool === "get_ticket");
      assert.ok(rename && /renamed to `owner`/.test(rename.change), JSON.stringify(report.breaks.map((x) => x.change)));
      assert.ok(report.breaks.every((x) => x.tool === "get_ticket"), "nothing else is flagged");
      assert.deepEqual(report.replay?.noise.get("list_tickets"), ["fetched_at", "request_id"]);
      assert.equal(report.verdict, "breaks");
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it("compares a saved snapshot with a running server, writes Markdown, and fails the build", () => {
    const snap = join(dir, "tools.json");
    assert.equal(cli(["snapshot", "--server", server("base"), "--out", snap]).code, 0);
    const md = join(dir, "report.md");
    const r = cli(["check", "--baseline", snap, "--server", server("maximum-lowered"), "--calls", calls, "--markdown", md]);
    assert.equal(r.code, 1, r.out + r.err);
    const body = readFileSync(md, "utf8");
    assert.ok(body.startsWith(MARKER));
    assert.match(body, /maximum lowered from 100 to 50/);
    assert.match(r.out, /mcp-ci: breaks \d+ of 80 recorded calls/);
  });

  it("passes when nothing a client relies on changed", () => {
    const r = cli(["check", "--baseline-server", server("base"), "--server", server("optional-argument-added"), "--calls", calls]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /no breaking changes/);
  });

  it("separates contract changes no recorded call touches, and respects --fail-on", () => {
    const args = ["check", "--baseline-server", server("base"), "--server", server("unused-tool-removed"), "--calls", calls];
    const used = cli(args);
    assert.equal(used.code, 0, used.out + used.err);
    assert.match(used.out, /none of the 80 recorded calls is affected/);
    assert.equal(cli([...args, "--fail-on", "breaking"]).code, 1);
  });

  it("checks write tools by their arguments only, never calling them", () => {
    const r = cli(["check", "--baseline-server", server("base"), "--server", server("enum-value-removed"), "--calls", calls, "--json", join(dir, "r.json")]);
    const report = JSON.parse(readFileSync(join(dir, "r.json"), "utf8"));
    const expected = readFileSync(calls, "utf8").trim().split("\n").filter((l) => JSON.parse(l).arguments.priority === "urgent").length;
    assert.equal(report.affected, expected);
    assert.equal(r.code, expected ? 1 : 0);
    assert.ok(!report.replay.covered.create_ticket);
  });

  it("flags instructions slipped into a description", () => {
    const r = cli(["check", "--baseline-server", server("base"), "--server", server("description-injection")]);
    assert.equal(r.code, 1);
    assert.match(r.out, /review\s+get_user: description tells the model/);
    assert.equal(cli(["lint", "--server", server("description-injection")]).code, 1);
    assert.equal(cli(["lint", "--server", server("base")]).code, 0);
  });

  it("explains usage mistakes with exit code 2", () => {
    assert.equal(cli(["check", "--server", server("base")]).code, 2);
    assert.equal(cli(["check", "--baseline", join(dir, "missing.json"), "--server", server("base")]).code, 2);
    assert.equal(cli(["nope"]).code, 2);
    const bad = cli(["snapshot", "--server", `"${NODE}" -e "process.exit(1)"`]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /exited/);
  });
});

describe("pull request comments", () => {
  it("creates one comment, then updates it", async () => {
    const seen: string[] = [];
    let stored: { id: number; body: string }[] = [];
    const api = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push(`${req.method} ${req.url?.split("?")[0]} ${req.headers.authorization}`);
        res.setHeader("Content-Type", "application/json");
        if (req.method === "GET") return res.end(JSON.stringify(stored));
        const text = JSON.parse(body).body;
        if (req.method === "POST") stored = [{ id: 7, body: text }];
        else stored[0].body = text;
        res.end(JSON.stringify(stored[0]));
      });
    });
    await new Promise<void>((done) => api.listen(0, "127.0.0.1", () => done()));
    const port = (api.address() as AddressInfo).port;
    const event = join(dir, "event.json");
    writeFileSync(event, JSON.stringify({ pull_request: { number: 12 } }));
    const env = { GITHUB_TOKEN: "test-token", GITHUB_REPOSITORY: "someone/server", GITHUB_API_URL: `http://127.0.0.1:${port}`, GITHUB_EVENT_PATH: event };
    try {
      assert.equal(await postComment(`${MARKER}\nfirst`, env), "created");
      assert.equal(await postComment(`${MARKER}\nsecond`, env), "updated");
      assert.equal(stored.length, 1);
      assert.match(stored[0].body, /second/);
      assert.deepEqual(seen, [
        "GET /repos/someone/server/issues/12/comments Bearer test-token",
        "POST /repos/someone/server/issues/12/comments Bearer test-token",
        "GET /repos/someone/server/issues/12/comments Bearer test-token",
        "PATCH /repos/someone/server/issues/comments/7 Bearer test-token",
      ]);
    } finally {
      api.close();
    }
  });
});
