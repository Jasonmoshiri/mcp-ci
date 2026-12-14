---
name: mcp-change-check
description: Check a change to an MCP server against recorded tool calls with mcp-ci before merging. Use when editing an MCP server's tools, arguments, results or descriptions, or when asked whether a server change is safe to ship.
---

# Checking an MCP server change with mcp-ci

## Before changing the server

If the repository has no `mcp-tools.json`, save the current tool list and commit it:

```console
npx github:Jasonmoshiri/mcp-ci snapshot --server "<command that starts the server>" --out mcp-tools.json
```

Recorded calls make the check far more useful. If the team has none, suggest recording against a test instance with `mcp-ci record --out mcp-calls.jsonl -- <server command>`. Never record against production data without asking.

## After changing it

Run the check. Use `--baseline-server` with the old version if it can run, since replay catches result changes a schema can't show.

```console
npx github:Jasonmoshiri/mcp-ci check --baseline mcp-tools.json --server "<command>" --calls mcp-calls.jsonl --markdown report.md
```

Then report to the person:
- **Recorded calls that break:** each one is a real client call that would now fail or get a different answer. Fix it, or say plainly who is affected.
- **Contract changes no recorded call touches:** breaking for clients not in the recording. Say so, and don't call them safe.
- **Descriptions marked review:** text aimed at the model. Never add such text yourself; if the change added it, point it out.
- **Write tools:** these were never called, so their behaviour wasn't checked. Say which ones.

Don't pass `--replay-also` for a tool that writes, deletes or sends anything unless the person confirms the server is a throwaway test instance.

When the change is intended, update the snapshot in the same pull request: `mcp-ci snapshot --server "<command>" --out mcp-tools.json`.
