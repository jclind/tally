// The figures public/app.js draws, run on a made-up database with a stub page and a fixed day. No server or browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as r from "../lib/report.mjs";

function money() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE items (item_id TEXT PRIMARY KEY, institution_name TEXT, last_sync TEXT, last_error TEXT);
    CREATE TABLE accounts (account_id TEXT PRIMARY KEY, item_id TEXT, name TEXT, mask TEXT, type TEXT, current REAL, credit_limit REAL);
    CREATE TABLE transactions (transaction_id TEXT PRIMARY KEY, item_id TEXT, account_id TEXT, date TEXT, name TEXT, merchant_name TEXT, amount REAL, pending INTEGER, category TEXT, category_detail TEXT, raw TEXT);
    INSERT INTO items (item_id, institution_name, last_sync) VALUES ('i1', 'Bank', '2027-01-01T12:00:00.000Z');
    INSERT INTO accounts (account_id, item_id, name, type, current) VALUES ('chk', 'i1', 'Checking', 'depository', 1000), ('card', 'i1', 'Card', 'credit', 250);`);
  r.setupViews(db);
  let n = 0;
  const spend = (date, amount, category = "GENERAL_MERCHANDISE") => db.prepare("INSERT INTO transactions (transaction_id, item_id, account_id, date, name, amount, pending, category) VALUES (?, 'i1', 'card', ?, 'STORE', ?, 0, ?)").run(`t${++n}`, date, amount, category);
  const bill = (who, frequency, next, amount) => db.prepare("INSERT INTO recurring (stream_id, item_id, direction, merchant_name, category, frequency, average_amount, last_amount, predicted_next_date, is_active, status) VALUES (?, 'i1', 'outflow', ?, 'GENERAL_SERVICES', ?, ?, ?, ?, 1, 'MATURE')").run(who, who, frequency, amount, amount, next);
  return { db, spend, bill };
}

// Draws one page as it would look at 10:00 on the given day, and returns the band and the cards as text.
async function draw(db, page, today, query = "") {
  const month = today.slice(0, 7), els = {};
  const el = (id) => els[id] ??= { innerHTML: "", dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, addEventListener() {}, setAttribute() {}, removeAttribute() {}, querySelectorAll: () => [], querySelector: () => null };
  const routes = {
    "/api/meta": () => ({ labels: r.LABELS, notSpending: r.NOT_SPENDING, accounts: [] }),
    "/api/summary": (q) => r.summary(db, today, q.get("month") ?? month),
    "/api/spending": (q) => ({ month: q.get("month") ?? month, categories: r.byCategory(db, q.get("month") ?? month, today), history: r.history(db, 12, month, today) }),
    "/api/recurring": () => r.recurring(db),
    "/api/goals": () => ({ goals: r.goals(db, today), accounts: [] }),
    "/api/status": () => ({ keys: true, used: 1, cap: 10, items: db.prepare("SELECT * FROM items").all().map((it) => ({ ...it, tx: { n: 1 }, holdings: { n: 0 }, accounts: db.prepare("SELECT * FROM accounts").all() })) }),
    "/api/sync-if-due": () => ({ synced: false }),
  };
  const at = new Date(`${today}T10:00:00`).getTime();
  class FixedDate extends Date { constructor(...a) { a.length ? super(...a) : super(at); } static now() { return at; } }
  const ctx = vm.createContext({
    Date: FixedDate, URLSearchParams, AbortSignal, setTimeout: () => 0, clearTimeout() {}, location: { hash: "" }, window: { addEventListener() {}, scrollTo() {} },
    document: { getElementById: (id) => id === "month" ? null : el(id), querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, removeEventListener() {}, documentElement: { dataset: {} }, activeElement: null },
    fetch: async (path) => { const u = new URL(path, "http://x"), out = JSON.parse(JSON.stringify(routes[u.pathname](u.searchParams))); return { ok: true, json: async () => out }; },
  });
  vm.runInContext(`${readFileSync(new URL("../public/app.js", import.meta.url), "utf8")}\nglobalThis.go = async (page, q, meta) => { META = meta; await PAGES[page](q); };`, ctx);
  await new Promise((ok) => setImmediate(ok)); // the page draws itself once when it loads, all in microtasks
  await ctx.go(page, new URLSearchParams(query), routes["/api/meta"]());
  const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return { hero: text(els.hero.innerHTML), page: text(els.page.innerHTML) };
}

test("Home, Spending, and the band round one month's total the same way", async () => {
  const { db, spend } = money();
  // Adding these four category totals as floating point gives 1638.4999999999998, a dollar less when rounded.
  for (const [amount, category] of [[1204.35, "GENERAL_MERCHANDISE"], [310.1, "TRAVEL"], [80.7, "MEDICAL"], [43.35, "PERSONAL_CARE"]]) spend("2026-12-05", amount, category);
  const home = await draw(db, "overview", "2026-12-31"), spending = await draw(db, "spending", "2026-12-31");
  assert.match(home.page, /You've spent \$1,639 so far/);
  assert.match(home.page, /Spent \$1,639/);
  assert.match(spending.hero, /\$1,639 4 transactions/);
});

test("a month whose refunds cancel its spending reads $0, not -$0", async () => {
  const { db, spend } = money();
  spend("2026-11-05", 20); spend("2026-11-06", -20.3); spend("2026-12-05", 40);
  assert.doesNotMatch((await draw(db, "spending", "2026-12-31")).page, /[-−]\$0(?!\d)/);
});

test("a weekly bill late from last month doesn't hide this month's charges", async () => {
  const { db, bill } = money();
  bill("Gym", "WEEKLY", "2026-12-30", 10);
  // December has the one late charge left. January has that one, then the 6th, 13th, 20th, and 27th.
  assert.match((await draw(db, "bills", "2026-12-31")).page, /Rest of December \$10 /);
  assert.match((await draw(db, "bills", "2027-01-01")).page, /Rest of January \$50 /);
  // By the 29th those January dates have passed, so only the late charge is left.
  assert.match((await draw(db, "bills", "2027-01-29")).page, /Rest of January \$10 /);
  bill("Rent", "MONTHLY", "2026-12-31", 700);
  assert.match((await draw(db, "bills", "2027-01-01")).page, /Rest of January \$750 /);
});

test("an account closed in the evening shows that day, not the next one in UTC", async () => {
  const { db } = money();
  db.prepare("UPDATE accounts SET closed_at = ? WHERE account_id = 'chk'").run(new Date("2026-12-30T22:00:00").toISOString());
  assert.match((await draw(db, "accounts", "2026-12-31")).page, /closed Dec 30/);
});
