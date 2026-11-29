// bin/daily.mjs against a fake tally and a fake Discord. Nothing real is posted.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const listen = (handler) => new Promise((ok) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => ok(s)); });
const body = (req) => new Promise((ok) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => ok(s ? JSON.parse(s) : {})); });

test("many alerts go out in several Discord messages, and only posted ones are marked sent", async () => {
  const alerts = Array.from({ length: 40 }, (_, i) => ({ key: `k${i}`, text: `Alert number ${i}: ${"x".repeat(60)}` }));
  const marked = [], posts = [], refused = [];
  let failAfter = Infinity, sendHook;
  // Like tally, the fake answers the job's two routes only to the secret in the file the job reads.
  const secret = "ab".repeat(32);
  const tally = await listen(async (req, res) => {
    const b = await body(req);
    if (req.headers["x-tally-job-secret"] !== secret) { refused.push(req.url); return res.writeHead(403).end("{}"); }
    if (req.url === "/api/daily") return res.end(JSON.stringify({ alerts, errors: [], ...(sendHook ? { webhook: sendHook } : {}) }));
    if (req.url === "/api/alerts-sent") { marked.push(...b.keys); return res.end("{}"); }
    res.writeHead(404).end();
  });
  const discord = await listen(async (req, res) => {
    const b = await body(req);
    if (posts.length >= failAfter) { res.writeHead(500).end(); return; }
    posts.push(b.content); res.writeHead(204).end();
  });
  const dir = mkdtempSync(join(tmpdir(), "tally-daily-"));
  writeFileSync(join(dir, "discord.env"), `DISCORD_WEBHOOK_URL=http://127.0.0.1:${discord.address().port}/hook\n`);
  writeFileSync(join(dir, "job-secret"), secret + "\n");
  const run = () => new Promise((ok) => {
    const p = spawn(process.execPath, [join(root, "bin/daily.mjs")], { env: { ...process.env, TALLY_PORT: String(tally.address().port), TALLY_DISCORD: join(dir, "discord.env"), TALLY_JOB_SECRET: join(dir, "job-secret"), TALLY_PAGE_URL: "" }, stdio: "ignore" });
    p.on("exit", ok);
  });
  try {
    assert.equal(await run(), 0);
    assert.ok(posts.length > 1, "split into several messages");
    assert.ok(posts.every((p) => p.length <= 2000));
    assert.equal(posts.join("\n").split("\n").length, 40, "every alert posted, none cut off");
    assert.deepEqual(marked, alerts.map((a) => a.key));
    assert.deepEqual(refused, [], "the job sent the secret on both routes");

    posts.length = 0; marked.length = 0; failAfter = 1;
    assert.equal(await run(), 1, "a failed post fails the job");
    assert.equal(posts.length, 1);
    assert.equal(marked.length, posts[0].split("\n").length, "only the posted message's alerts are marked sent");

    // A webhook sent by tally (the Settings page) wins over the file.
    const other = await listen(async (req, res) => { await body(req); otherPosts++; res.writeHead(204).end(); });
    let otherPosts = 0; posts.length = 0; failAfter = Infinity;
    sendHook = `http://127.0.0.1:${other.address().port}/hook`;
    assert.equal(await run(), 0);
    assert.ok(otherPosts > 0 && posts.length === 0, "posted to the webhook tally sent");
    other.close();

    // With no secret file the job can't sync. It says so in one post and marks nothing sent.
    rmSync(join(dir, "job-secret"));
    posts.length = 0; marked.length = 0; sendHook = undefined;
    assert.equal(await run(), 0);
    assert.deepEqual(refused, ["/api/daily"]);
    assert.equal(posts.length, 1);
    assert.match(posts[0], /daily sync didn't run/);
    assert.equal(marked.length, 0);
  } finally {
    tally.close(); discord.close(); rmSync(dir, { recursive: true, force: true });
  }
});
