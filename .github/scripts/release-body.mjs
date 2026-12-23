#!/usr/bin/env node
/**
 * release-body.mjs — generate the GitHub Release body from git history.
 *
 * Usage: node .github/scripts/release-body.mjs <tag> [outputFile] [--notes]
 *   <tag>        version tag, e.g. v0.2.41 (also accepts without the v prefix)
 *   outputFile   optional; defaults to stdout
 *   --notes      emit compact plain-text notes for latest.json instead of the
 *                full Markdown release body (no download table / commit links)
 *
 * Range: previous reachable version tag (exclusive) .. current tag (inclusive).
 * If the tag does not exist yet (manual workflow_dispatch), HEAD is used.
 *
 * Commits are grouped by their `[ADD]` / `[IMP]` / `[REF]` / `[REM]` / `[FIX]`
 * prefix (the OopsEditor commit convention), followed by a download table.
 * Commits published from an issue show the issue link: the mapping comes from
 * `oopshelper/issue-<N>` branches locally and from the publish comments
 * (`commit URL`) through the GitHub API in CI; `#N` references in commit
 * messages are used as a fallback.
 */

import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const DEFAULT_REPO = "object-1ve/OopsEditor";

const SECTIONS = [
  { type: "ADD", heading: "✨ 新功能" },
  { type: "IMP", heading: "⚡ 优化" },
  { type: "REF", heading: "♻️ 重构" },
  { type: "REM", heading: "🗑️ 移除" },
  { type: "FIX", heading: "🐛 修复" },
  { type: "OTHER", heading: "📦 其他" },
];

function tryExec(cmd) {
  try {
    return execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

function normalizeTag(raw) {
  return raw.startsWith("v") ? raw : `v${raw}`;
}

function previousTag(tag) {
  const out = tryExec(`git describe --tags --abbrev=0 ${tag}~1`);
  return out ? out.trim() : null;
}

function issueRef(text) {
  const match = text.match(/(?:^|[^\w])#(\d+)\b/);
  return match ? Number(match[1]) : null;
}

function stripTrailingIssueRef(text) {
  return text.replace(/\s*[（(]#\d+[）)]\s*$/, "").trim() || text;
}

function parseCommits(log) {
  const items = [];
  for (const record of log.split("\0")) {
    if (!record.trim()) continue;
    const [hashRaw, subjectRaw = "", bodyRaw = ""] = record.split("\x1f");
    const hash = hashRaw.trim();
    if (!hash) continue;
    const subject = subjectRaw.trim();
    const body = bodyRaw.trim();
    const match = subject.match(/^\[(ADD|IMP|REF|REM|FIX)\]\s*(.*)$/i);
    const type = match ? match[1].toUpperCase() : "OTHER";
    const rawText = match ? match[2].trim() || subject : subject;
    const text = stripTrailingIssueRef(rawText);
    items.push({
      hash,
      short: hash.slice(0, 7),
      text,
      type,
      messageIssue: issueRef(`${subject}\n${body}`),
      issue: null,
    });
  }
  return items;
}

function grouped(items) {
  return SECTIONS.map((section) => ({
    ...section,
    entries: items.filter((item) => item.type === section.type),
  })).filter((section) => section.entries.length > 0);
}

/** Map tip commit hash -> issue number from local `oopshelper/issue-<N>` branches. */
function localIssueMap() {
  const map = new Map();
  // `git show-ref` avoids `%(...)` format atoms, which cmd.exe treats as grouping.
  const out = tryExec("git show-ref");
  if (!out) return map;
  for (const line of out.split(/\r?\n/)) {
    const space = line.indexOf(" ");
    if (space < 0) continue;
    const hash = line.slice(0, space).trim().toLowerCase();
    const ref = line.slice(space + 1).trim();
    const match = ref.match(/^(?:refs\/heads|refs\/remotes\/origin)\/(?:oopshelper|oopseditor)\/issue-(\d+)$/);
    if (match) map.set(hash, Number(match[1]));
  }
  return map;
}

function lookupIssue(map, hash) {
  if (map.has(hash)) return map.get(hash);
  for (const [key, issue] of map) {
    if (key.length >= 7 && (hash.startsWith(key) || key.startsWith(hash))) return issue;
  }
  return null;
}

async function fetchIssueMap(repo, token, since) {
  const apiBase = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
  const [owner, name] = repo.split("/");
  if (!owner || !name) return new Map();
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "OopsEditor-release-notes",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const getJson = async (url) => {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`GitHub API ${response.status} (${url})`);
    return response.json();
  };

  const sinceQuery = since ? `&since=${encodeURIComponent(since)}` : "";
  const issues = [];
  for (let page = 1; ; page += 1) {
    const url = `${apiBase}/repos/${owner}/${name}/issues?state=all&sort=updated&direction=desc&per_page=100&page=${page}${sinceQuery}`;
    const batch = await getJson(url);
    issues.push(...batch.filter((issue) => !issue.pull_request));
    if (batch.length < 100) break;
  }

  const map = new Map();
  for (const issue of issues) {
    for (let page = 1; ; page += 1) {
      const url = `${apiBase}/repos/${owner}/${name}/issues/${issue.number}/comments?per_page=100&page=${page}`;
      const comments = await getJson(url);
      for (const comment of comments) {
        const body = String(comment.body || "");
        for (const match of body.matchAll(/\/commit\/([0-9a-fA-F]{7,40})/g)) {
          map.set(match[1].toLowerCase(), Number(issue.number));
        }
      }
      if (comments.length < 100) break;
    }
  }
  return map;
}

/** Issues published before this release cannot be referenced by its commits. */
function sinceDate(prevTag) {
  if (!prevTag) return null;
  const raw = tryExec(`git log -1 --format=%cI ${prevTag}`);
  if (!raw) return null;
  const time = Date.parse(raw.trim());
  if (Number.isNaN(time)) return null;
  return new Date(time - 24 * 60 * 60 * 1000).toISOString();
}

function buildReleaseBody(version, items, repo) {
  const parts = [];
  for (const section of grouped(items)) {
    parts.push(`### ${section.heading}`, "");
    for (const item of section.entries) {
      const links = [];
      if (item.issue) {
        links.push(`[#${item.issue}](https://github.com/${repo}/issues/${item.issue})`);
      }
      links.push(`[${item.short}](https://github.com/${repo}/commit/${item.hash})`);
      parts.push(`- ${item.text}（${links.join(" · ")}）`);
    }
    parts.push("");
  }
  if (items.length === 0) {
    parts.push("该版本没有新的提交。", "");
  }
  parts.push(
    "### ⏬ 下载",
    "",
    "| 平台 | 下载 |",
    "| --- | --- |",
    `| Windows · x86_64 · MSI | \`OopsEditor_${version}_x64_zh-CN.msi\` |`,
    "",
    "校验值见 `SHA256SUMS.txt`，`latest.json` 为应用内更新清单。",
    "",
  );
  return parts.join("\n");
}

function buildUpdaterNotes(items) {
  const parts = [];
  for (const section of grouped(items)) {
    parts.push(section.heading);
    for (const item of section.entries) {
      parts.push(`- ${item.text}`);
    }
    parts.push("");
  }
  if (items.length === 0) {
    parts.push("该版本没有新的提交。");
  }
  return `${parts.join("\n").trimEnd()}\n`;
}

async function main() {
  const args = process.argv.slice(2);
  const notes = args.includes("--notes");
  const positional = args.filter((arg) => arg !== "--notes");
  if (positional.length < 1 || positional.length > 2) {
    console.error("用法: node .github/scripts/release-body.mjs <tag> [outputFile] [--notes]");
    process.exit(2);
  }
  const tag = normalizeTag(positional[0]);
  const outFile = positional[1];
  const version = tag.replace(/^v/, "");

  // `^{commit}` is mangled by cmd.exe on Windows runners, so check the tag ref
  // directly; otherwise the range silently falls back to the whole history.
  const tagExists = tryExec(`git rev-parse --verify --quiet refs/tags/${tag}`) !== null;
  let prevTag = null;
  let range;
  if (tagExists) {
    prevTag = previousTag(tag);
    range = prevTag ? `${prevTag}..${tag}` : tag;
  } else {
    range = "HEAD";
  }

  const log = tryExec(
    `git log --no-merges -z --format=%H%x1f%s%x1f%b --no-decorate ${range}`,
  );
  if (log === null) {
    console.error(`无法从 git 获取提交记录（范围: ${range}）。`);
    process.exit(1);
  }
  const items = parseCommits(log);
  const repo = process.env.GITHUB_REPOSITORY || DEFAULT_REPO;

  if (!notes) {
    const issueMap = localIssueMap();
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (token) {
      try {
        const apiMap = await fetchIssueMap(repo, token, sinceDate(prevTag));
        for (const [hash, issue] of apiMap) issueMap.set(hash, issue);
      } catch (err) {
        console.error(`无法从 GitHub API 获取 issue 对应关系：${err.message || err}`);
      }
    }
    for (const item of items) {
      item.issue = lookupIssue(issueMap, item.hash) ?? item.messageIssue;
    }
  }

  const body = notes ? buildUpdaterNotes(items) : buildReleaseBody(version, items, repo);

  if (outFile) {
    writeFileSync(outFile, body);
    console.log(`已写入 ${outFile}`);
  } else {
    process.stdout.write(body);
  }
}

await main();
