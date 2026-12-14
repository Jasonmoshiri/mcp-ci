// Post the report on the pull request, or update the comment mcp-ci left there before, so a busy pull
// request gets one comment that stays current rather than one per push.

import { readFileSync } from "node:fs";
import process from "node:process";
import { MARKER } from "./report.ts";

export class CommentError extends Error {}

type Env = { [name: string]: string | undefined };

function pullNumber(env: Env): number {
  if (env.MCPCI_PR) return Number(env.MCPCI_PR);
  if (!env.GITHUB_EVENT_PATH) throw new CommentError("not running in a GitHub Actions pull request (GITHUB_EVENT_PATH is not set)");
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const number = event.pull_request?.number ?? event.issue?.number;
  if (!number) throw new CommentError("this workflow run is not for a pull request");
  return Number(number);
}

export async function postComment(body: string, env: Env = process.env): Promise<"created" | "updated"> {
  const token = env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  if (!token) throw new CommentError("GITHUB_TOKEN is not set");
  if (!repo) throw new CommentError("GITHUB_REPOSITORY is not set");
  if (!body.includes(MARKER)) body = `${MARKER}\n${body}`;
  const api = (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, "");
  const issue = pullNumber(env);
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
    "User-Agent": "mcp-ci",
  };
  const call = async (method: string, url: string, payload?: object) => {
    const res = await fetch(url, { method, headers, body: payload ? JSON.stringify(payload) : undefined });
    if (!res.ok) {
      const hint = res.status === 403 ? " (the workflow needs `permissions: pull-requests: write`)" : "";
      throw new CommentError(`GitHub answered ${res.status} to ${method} ${url}${hint}`);
    }
    return res.json();
  };
  for (let page = 1; page <= 20; page++) {
    const comments = await call("GET", `${api}/repos/${repo}/issues/${issue}/comments?per_page=100&page=${page}`) as { id: number; body?: string }[];
    const mine = comments.find((c) => c.body?.includes(MARKER));
    if (mine) {
      await call("PATCH", `${api}/repos/${repo}/issues/comments/${mine.id}`, { body });
      return "updated";
    }
    if (comments.length < 100) break;
  }
  await call("POST", `${api}/repos/${repo}/issues/${issue}/comments`, { body });
  return "created";
}
