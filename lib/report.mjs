import { createHash } from "node:crypto";

// Every money rule tally uses: what counts as spending, income, net worth, budgets, and alerts.
// Plaid's sign: a positive amount is money out, a negative amount is money in.

export const LABELS = {
  GROCERIES: "Groceries", FOOD_AND_DRINK: "Food & drink", GAS: "Gas", TRANSPORTATION: "Transportation",
  GENERAL_MERCHANDISE: "Shopping", RENT_AND_UTILITIES: "Bills & utilities", GENERAL_SERVICES: "Services",
  ENTERTAINMENT: "Entertainment", PERSONAL_CARE: "Personal care", MEDICAL: "Medical", TRAVEL: "Travel",
  HOME_IMPROVEMENT: "Home", GOVERNMENT_AND_NON_PROFIT: "Taxes & donations", BANK_FEES: "Fees",
  LOAN_PAYMENTS: "Loan payments", OTHER: "Other", INCOME: "Income", TRANSFER: "Transfer",
};
// Never counted as spending.
export const NOT_SPENDING = ["INCOME", "TRANSFER"];

// Category order: a manual override on the transaction, then a merchant rule, then Plaid's category.
// Plaid's transfers and card payments become TRANSFER, and gas and groceries get their own categories.
// Search compares letters and digits only, so "mcdonalds" finds "McDonald's" and "taco bell" finds "TACO BELL #123".
export const squash = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

// Merchant logos. Plaid sends a logo address with many transactions. The server copies each one into data/logos once
// (cacheLogos in server.mjs), and the page only loads that copy, so it works offline and never calls Plaid's servers.
// logo() in SQL is null until the copy exists; the page then shows the category dot or the first letter.
export const logos = new Map(); // id -> file name in data/logos
export const logoId = (url) => createHash("sha256").update(url).digest("hex").slice(0, 20);
const logoPath = (url) => { if (!url) return null; const id = logoId(url); return logos.has(id) ? `/logo/${id}` : null; };
// The merchant's own logo first, then the first counterparty's (a payment app like Venmo, say).
export const LOGO_URL = (t) => `coalesce(json_extract(${t}.raw, '$.logo_url'), json_extract(${t}.raw, '$.counterparties[0].logo_url'))`;

export function setupViews(db) {
  db.function("squash", { deterministic: true }, squash);
  db.function("logo", { deterministic: false }, logoPath);
  // An account Plaid stops returning is closed: kept for its history, left out of balances and net worth.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('accounts') WHERE name = 'closed_at'").get()) db.exec("ALTER TABLE accounts ADD COLUMN closed_at TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS overrides (transaction_id TEXT PRIMARY KEY, category TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rules (merchant TEXT PRIMARY KEY, category TEXT NOT NULL, created_at TEXT);
    CREATE TABLE IF NOT EXISTS budgets (category TEXT PRIMARY KEY, monthly REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS goals (id INTEGER PRIMARY KEY, name TEXT NOT NULL, account_id TEXT NOT NULL UNIQUE, target REAL NOT NULL,
      by_month TEXT, start_balance REAL, created_at TEXT);
    CREATE TABLE IF NOT EXISTS recurring (
      stream_id TEXT PRIMARY KEY, item_id TEXT NOT NULL, account_id TEXT, direction TEXT, description TEXT,
      merchant_name TEXT, category TEXT, frequency TEXT, average_amount REAL, last_amount REAL, first_date TEXT,
      last_date TEXT, predicted_next_date TEXT, is_active INTEGER, status TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS stream_kinds (merchant TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at TEXT);
    CREATE TABLE IF NOT EXISTS stream_names (stream_id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT);
    CREATE TABLE IF NOT EXISTS alerts_sent (key TEXT PRIMARY KEY, sent_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS balances (date TEXT NOT NULL, account_id TEXT NOT NULL, type TEXT, current REAL, PRIMARY KEY (date, account_id));
    DROP VIEW IF EXISTS tx;
    CREATE VIEW tx AS
    SELECT t.transaction_id, t.item_id, t.account_id, t.date, t.name, t.merchant_name, t.amount, t.pending,
      t.category AS plaid_category, t.category_detail,
      coalesce(nullif(t.merchant_name, ''), t.name) AS who,
      lower(coalesce(nullif(t.merchant_name, ''), t.name)) AS mkey,
      coalesce(o.category, r.category, CASE
        -- A virtual card charge (Privacy.com) is a purchase, though Plaid calls it a transfer out. Its name holds a date,
        -- so no merchant rule fits it: it counts as Other until a category is set on it.
        WHEN t.name LIKE 'PWP*Privacy%' OR t.name LIKE 'Privacy.com%' THEN 'OTHER'
        WHEN t.category IN ('TRANSFER_IN', 'TRANSFER_OUT') OR t.category_detail = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' THEN 'TRANSFER'
        WHEN t.category_detail = 'TRANSPORTATION_GAS' THEN 'GAS'
        WHEN t.category_detail = 'FOOD_AND_DRINK_GROCERIES' THEN 'GROCERIES'
        ELSE coalesce(t.category, 'OTHER') END) AS cat,
      o.category IS NOT NULL AS overridden, r.category IS NOT NULL AS ruled,
      a.type AS account_type, a.name AS account_name, a.mask AS account_mask, logo(${LOGO_URL("t")}) AS logo
    FROM transactions t
    LEFT JOIN overrides o ON o.transaction_id = t.transaction_id
    LEFT JOIN rules r ON r.merchant = lower(coalesce(nullif(t.merchant_name, ''), t.name))
    LEFT JOIN accounts a ON a.account_id = t.account_id;
  `);
  // Added with subscriptions: the stream's detailed category, and its charges, for the price check.
  for (const col of ["category_detail", "transaction_ids"]) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('recurring') WHERE name = ?").get(col)) db.exec(`ALTER TABLE recurring ADD COLUMN ${col} TEXT`);
  }
  // Added with repeating budgets: months between (1 monthly, 0 once), the month it starts or falls in, and the month
  // rollover started (null when it doesn't roll over).
  for (const [col, type] of [["every", "INTEGER NOT NULL DEFAULT 1"], ["start", "TEXT"], ["rollover_from", "TEXT"]]) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('budgets') WHERE name = ?").get(col)) db.exec(`ALTER TABLE budgets ADD COLUMN ${col} ${type}`);
  }
}

const SPEND_WHERE = `cat NOT IN ('INCOME', 'TRANSFER') AND account_type IN ('depository', 'credit')`;
const INCOME_WHERE = `cat = 'INCOME' AND account_type = 'depository'`;

// A total in whole cents. Amounts are stored as floating point, so a plain sum of $6.45, $10.46, and $33.09 can come out
// a hair over $50 and read as over a $50 budget. Adding 0.0 turns a negative zero into zero.
const SUM = (sign = "") => `round(${sign}coalesce(sum(amount), 0), 2) + 0.0`;

export const localDate = (d = new Date()) => d.toLocaleDateString("en-CA");
export const monthOf = (date) => date.slice(0, 7);
export function shiftMonth(month, by) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(y, m - 1 + by, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function netWorth(db) {
  const rows = db.prepare("SELECT type, sum(coalesce(current, 0)) total FROM accounts WHERE closed_at IS NULL GROUP BY type").all();
  const by = Object.fromEntries(rows.map((r) => [r.type, r.total]));
  const cash = by.depository ?? 0, investments = by.investment ?? 0, owed = (by.credit ?? 0) + (by.loan ?? 0);
  return { cash, investments, owed, total: cash + investments - owed };
}

// One balance per account per day, for the net worth chart. A later sync the same day replaces that day's row.
// An account that failed to sync keeps its last known balance, so a bad sync doesn't dent the line.
export function recordBalances(db, today = localDate()) {
  db.prepare("INSERT OR REPLACE INTO balances (date, account_id, type, current) SELECT ?, account_id, type, current FROM accounts WHERE current IS NOT NULL AND closed_at IS NULL").run(today);
}

export function netWorthHistory(db, days = 365, today = localDate()) {
  const from = localDate(new Date(new Date(today + "T12:00:00").getTime() - days * 864e5));
  // The same accounts netWorth() counts: its four types, and a closed one only until the day it closed. That day can
  // already hold a balance for it, from a sync before it closed.
  return db.prepare(`SELECT b.date, sum(CASE WHEN b.type IN ('credit', 'loan') THEN -b.current ELSE b.current END) total
                     FROM balances b LEFT JOIN accounts a USING (account_id)
                     WHERE b.date >= ? AND b.type IN ('depository', 'investment', 'credit', 'loan')
                       AND (a.closed_at IS NULL OR b.date < date(a.closed_at, 'localtime'))
                     GROUP BY b.date ORDER BY b.date`).all(from);
}

export const isMonth = (m) => typeof m === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
const daysIn = (month) => new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
const pad2 = (n) => String(n).padStart(2, "0");

export function spentBetween(db, from, to) {
  return db.prepare(`SELECT ${SUM()} s FROM tx WHERE ${SPEND_WHERE} AND date >= ? AND date <= ?`).get(from, to).s;
}

// Every month figure takes upTo (normally today), so a charge a bank dates in the future doesn't count yet.
export function byCategory(db, month, upTo = "9999-12-31") {
  return db.prepare(`SELECT cat, ${SUM()} spent, count(*) n FROM tx WHERE ${SPEND_WHERE} AND substr(date, 1, 7) = ? AND date <= ?
                     GROUP BY cat HAVING abs(spent) > 0.005 ORDER BY spent DESC`).all(month, upTo);
}

export function history(db, months, end, upTo = "9999-12-31") {
  const start = shiftMonth(end, -(months - 1));
  const spend = db.prepare(`SELECT substr(date, 1, 7) m, ${SUM()} v FROM tx WHERE ${SPEND_WHERE} AND substr(date, 1, 7) BETWEEN ? AND ? AND date <= ? GROUP BY m`).all(start, end, upTo);
  const inc = db.prepare(`SELECT substr(date, 1, 7) m, ${SUM("-")} v FROM tx WHERE ${INCOME_WHERE} AND substr(date, 1, 7) BETWEEN ? AND ? AND date <= ? GROUP BY m`).all(start, end, upTo);
  const first = db.prepare("SELECT min(date) d FROM transactions").get().d;
  const s = new Map(spend.map((r) => [r.m, r.v])), i = new Map(inc.map((r) => [r.m, r.v]));
  const out = [];
  for (let k = 0; k < months; k++) {
    const m = shiftMonth(start, k);
    // A month before the first transaction has no data, which is different from $0.
    out.push({ month: m, spent: s.get(m) ?? 0, income: i.get(m) ?? 0, hasData: !!first && monthOf(first) <= m });
  }
  return out;
}

// Budgets. Each is set by the owner, one category at a time; tally only suggests an amount: the average of the last
// 3 full months, rounded up to $10. A budget repeats every month, every 2, 3, 6, or 12 months from its start month,
// or falls in one month only (every = 0). It counts only in the months it's due; in the others its category's
// spending goes to Everything else. A monthly budget can roll over: each month from rollover_from on starts the next
// with what was left, or short by what went over. tally keeps no budget history, so a past month shows today's budgets.
export const EVERYTHING_ELSE = "EVERYTHING_ELSE";
export const REPEATS = [1, 2, 3, 6, 12, 0];
const monthsBetween = (a, b) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));
export function dueIn(b, month) {
  if (b.every === 1) return true;
  const d = monthsBetween(b.start, month);
  return b.every === 0 ? d === 0 : d >= 0 && d % b.every === 0;
}
// The first month at or after this one that the budget is due, or null for a one-month budget already past.
function nextDue(b, month) {
  const d = monthsBetween(b.start, month);
  if (d <= 0) return b.start;
  return b.every === 0 ? null : shiftMonth(month, (b.every - (d % b.every)) % b.every);
}
const cents = (v) => Math.round(v * 100) / 100;
function carryInto(db, b, month, upTo) {
  if (!b.rollover_from || b.every !== 1 || month <= b.rollover_from) return 0;
  const spent = db.prepare(`SELECT coalesce(sum(amount), 0) s FROM tx WHERE ${SPEND_WHERE} AND cat = ? AND substr(date, 1, 7) >= ? AND substr(date, 1, 7) < ? AND date <= ?`)
    .get(b.category, b.rollover_from, month, upTo).s;
  return cents(b.monthly * monthsBetween(b.rollover_from, month) - spent);
}

export function budgets(db, month, upTo = "9999-12-31") {
  const set = new Map(db.prepare("SELECT category, monthly, every, start, rollover_from FROM budgets WHERE category != ?").all(EVERYTHING_ELSE).map((r) => [r.category, r]));
  const spent = new Map(byCategory(db, month, upTo).map((r) => [r.cat, r.spent]));
  const from = shiftMonth(month, -3), to = shiftMonth(month, -1);
  const avg = new Map(db.prepare(`SELECT cat, sum(amount) / 3.0 v FROM tx WHERE ${SPEND_WHERE} AND substr(date, 1, 7) BETWEEN ? AND ? GROUP BY cat`)
    .all(from, to).map((r) => [r.cat, r.v]));
  const cats = new Set([...set.keys(), ...spent.keys(), ...[...avg].filter(([, v]) => v >= 5).map(([k]) => k)]);
  return [...cats].filter((c) => !NOT_SPENDING.includes(c)).map((c) => {
    const b = set.get(c), row = {
      category: c, label: LABELS[c] ?? c, budget: b?.monthly ?? null, spent: spent.get(c) ?? 0,
      suggested: avg.get(c) > 0 ? Math.ceil(avg.get(c) / 10) * 10 : null,
    };
    if (!b) return row;
    const opts = { ...b, start: b.start ?? month };
    const carry = carryInto(db, opts, month, upTo);
    return { ...row, every: opts.every, start: opts.start, rollover: !!b.rollover_from && b.every === 1, carry,
      limit: cents(b.monthly + carry), due: dueIn(opts, month), next: nextDue(opts, month) };
  }).sort((a, b) => (b.budget ?? 0) - (a.budget ?? 0) || b.spent - a.spent);
}

// Everything else: one optional budget for all spending in categories with no budget due this month.
export function everythingElse(db, month, upTo = "9999-12-31", rows = budgets(db, month, upTo)) {
  const covered = new Set(rows.filter((r) => r.budget != null && r.due).map((r) => r.category));
  const spent = cents(byCategory(db, month, upTo).filter((c) => !covered.has(c.cat)).reduce((t, c) => t + c.spent, 0));
  const budget = db.prepare("SELECT monthly FROM budgets WHERE category = ?").get(EVERYTHING_ELSE)?.monthly ?? null;
  return { category: EVERYTHING_ELSE, label: "Everything else", budget, limit: budget, spent, every: 1, carry: 0, due: true };
}

export function recurring(db) {
  return db.prepare(`SELECT r.stream_id, r.direction, coalesce(nullif(r.merchant_name, ''), r.description) who, r.description, r.category, r.category_detail, r.frequency, r.transaction_ids, k.kind, n.name,
      r.average_amount, r.last_amount, r.last_date, r.predicted_next_date, r.is_active, r.status, a.name account_name, a.mask account_mask,
      (SELECT logo(${LOGO_URL("t")}) FROM transactions t WHERE CASE WHEN nullif(r.merchant_name, '') IS NOT NULL
        THEN t.merchant_name = r.merchant_name ELSE t.name = r.description END
        ORDER BY ${LOGO_URL("t")} IS NULL, t.date DESC LIMIT 1) logo
    FROM recurring r LEFT JOIN accounts a ON a.account_id = r.account_id
    LEFT JOIN stream_kinds k ON k.merchant = lower(coalesce(nullif(r.merchant_name, ''), r.description))
    LEFT JOIN stream_names n ON n.stream_id = r.stream_id
    ORDER BY r.is_active DESC, r.predicted_next_date`).all().map((r) => {
    const { transaction_ids, kind, ...rest } = r;
    const out = { ...rest, is_transfer: isTransferStream(r) };
    const price = Math.abs(r.last_amount ?? r.average_amount ?? 0);
    out.subscription = r.direction === "outflow" && (kind ? kind === "sub" : looksLikeSubscription(out));
    const rows = charges(db, transaction_ids);
    out.price = price;
    out.price_monthly = price * (PER_MONTH[r.frequency] ?? 0);
    // What the next charge should be, used by every amount and total: a subscription's latest price, else
    // expectedCharge() from the recent charges.
    out.expected = out.subscription ? price : expectedCharge(rows) ?? Math.abs(r.average_amount ?? 0);
    out.monthly = out.expected * (PER_MONTH[r.frequency] ?? 0);
    out.price_up = out.subscription ? priceUp(rows) : null;
    return out;
  });
}

// tally's guess at a subscription: a charge on a regular schedule that Plaid is sure of, and isn't a bill. Bills are
// housing, metered utilities, loans and card payments, insurance, and bank fees; phone, internet, and cable count as
// subscriptions. Plaid's category for a stream can be wrong (it calls a hosting bill an account transfer), so
// transfers are left out by name (isTransferStream), not by category. The owner can move a charge either way, by
// merchant (setStreamKind).
const BILL = /^(RENT_AND_UTILITIES(_RENT|_GAS_AND_ELECTRICITY|_WATER|_SEWAGE_AND_WASTE_MANAGEMENT|_OTHER_UTILITIES)?$|LOAN_PAYMENTS|BANK_FEES)|INSURANCE/;
const looksLikeSubscription = (r) => !r.is_transfer && !BILL.test(r.category_detail ?? r.category ?? "")
  && r.frequency && r.frequency !== "UNKNOWN" && !["EARLY_DETECTION", "TOMBSTONED"].includes(r.status);

// A subscription costs more when its two or three charges before the latest were one price, and the latest is at
// least 50 cents higher. A stream that mixes prices (several subscriptions from one store, say) never counts, and
// the note lasts one charge: by the next, the charges before it no longer match.
function priceUp(rows) {
  if (rows.length < 3) return null;
  const last = rows.at(-1), before = rows.slice(-4, -1), was = before.at(-1).cents;
  if (before.some((t) => Math.abs(t.cents - was) > 1) || last.cents - was < 50) return null;
  return { from: was / 100, to: last.cents / 100, date: last.date };
}

// A stream's posted charges, oldest first, in whole cents.
const charges = (db, ids) => !ids ? [] : db.prepare("SELECT amount, date FROM transactions WHERE transaction_id IN (SELECT value FROM json_each(?)) AND pending = 0 ORDER BY date")
  .all(ids).map((t) => ({ cents: Math.round(Math.abs(t.amount) * 100), date: t.date }));

// The next charge of a bill: the latest when the last two match (a fixed price, even one that just changed), else
// the average of the last three (a bill that varies, like electricity). Plaid's own average spans the stream's whole
// history, so after a price change it lags for months. Null without charges, and the caller falls back to Plaid's.
function expectedCharge(rows) {
  if (!rows.length) return null;
  const [a, b] = [rows.at(-1).cents, rows.at(-2)?.cents];
  if (b != null && Math.abs(a - b) <= 1) return a / 100;
  const last3 = rows.slice(-3);
  return Math.round(last3.reduce((t, x) => t + x.cents, 0) / last3.length) / 100;
}

// The owner's call on one merchant's repeating charge: "sub", "bill", or null to go back to tally's guess.
export function setStreamKind(db, { who, kind }) {
  if (!who) throw bad("No such charge");
  // SQLite's lower(), the same as the lookup in recurring(): JavaScript's toLowerCase() also lowercases letters like É.
  const key = String(who);
  if (kind == null) db.prepare("DELETE FROM stream_kinds WHERE merchant = lower(?)").run(key);
  else if (kind === "sub" || kind === "bill") db.prepare("INSERT OR REPLACE INTO stream_kinds VALUES (lower(?), ?, ?)").run(key, kind, new Date().toISOString());
  else throw bad("kind is sub or bill");
  return { ok: true };
}

// The owner's name for one repeating charge, by Plaid's stream id: one store can bill two subscriptions under one
// name, so a name per merchant couldn't tell them apart. Empty goes back to Plaid's name. If Plaid replaces the
// stream with a new id, the charge shows Plaid's name again.
export function setStreamName(db, { stream_id, name }) {
  if (!stream_id || !db.prepare("SELECT 1 FROM recurring WHERE stream_id = ?").get(String(stream_id))) throw bad("No such charge");
  const clean = String(name ?? "").replace(/\s+/g, " ").trim();
  if (clean.length > 60) throw bad("Keep the name to 60 characters");
  if (!clean) db.prepare("DELETE FROM stream_names WHERE stream_id = ?").run(String(stream_id));
  else db.prepare("INSERT OR REPLACE INTO stream_names VALUES (?, ?, ?)").run(String(stream_id), clean, new Date().toISOString());
  return { ok: true };
}

// Card payments and transfers among your own accounts repeat, but they aren't bills. Plaid's category alone isn't
// enough: it labels some real bills (a hosting bill, for one) as transfers, so the name decides.
export const isTransferStream = (r) => /\b(pmt|payment|transfer|xfer|autopay)\b/i.test(`${r.who ?? ""} ${r.description ?? ""}`);

const PER_MONTH = { WEEKLY: 52 / 12, BIWEEKLY: 26 / 12, SEMI_MONTHLY: 2, MONTHLY: 1, ANNUALLY: 1 / 12 };
export const monthlyCost = (r) => Math.abs(r.average_amount ?? 0) * (PER_MONTH[r.frequency] ?? 0);

export function upcoming(db, today, days) {
  const until = localDate(new Date(new Date(today + "T12:00:00").getTime() + days * 864e5));
  return recurring(db).filter((r) => r.direction === "outflow" && r.is_active && r.predicted_next_date
    && r.predicted_next_date >= today && r.predicted_next_date <= until && !r.is_transfer);
}

// Transfers between the owner's own accounts: the same amount out of one and into another, dated at most 3 days apart.
// Each side is used once. Both sides are transactions already counted as transfers, or unlisted money (gaps, from
// unlisted() below). Returns the ids that found their other side: transaction ids, and "gap:" plus an account id.
// A match is proof of a transfer. No match proves nothing, since the other side may be at a bank tally can't see.
export function transferPairs(db, from, to, gaps = []) {
  const legs = [...db.prepare(`SELECT transaction_id id, account_id, date, amount, account_type = 'depository' cash, category_detail = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' payment
      FROM tx WHERE cat = 'TRANSFER' AND date BETWEEN ? AND ?`).all(addDays(from, -3), addDays(to, 3)),
    ...gaps.map((g) => ({ ...g, id: `gap:${g.account_id}`, cash: 1 }))];
  const apart = (a, b) => Math.abs(Date.parse(a.date) - Date.parse(b.date)) / 864e5;
  // Each deposit's possible other sides, nearest first. A card payment is never the other side of a cash deposit.
  const ins = legs.filter((a) => a.amount < 0).map((a) => ({ id: a.id, date: a.date, near: legs.filter((b) => b.account_id !== a.account_id
    && Math.round(b.amount * 100) === Math.round(-a.amount * 100) && apart(a, b) <= 3 && !(a.cash && b.payment)).sort((x, y) => apart(a, x) - apart(a, y)) }));
  // A deposit can move one already paired to its next choice, so equal amounts on nearby days all find a side.
  const taken = new Map();
  const place = (a, tried = new Set()) => a.near.some((b) => !tried.has(b.id) && tried.add(b.id) && (!taken.has(b.id) || place(taken.get(b.id), tried)) && taken.set(b.id, a));
  for (const a of ins.filter((x) => x.near.length).sort((x, y) => apart(x, x.near[0]) - apart(y, y.near[0]))) place(a);
  return new Set([...taken].flatMap(([id, a]) => [id, a.id]));
}

// Deposits of $50 or more in a month that tally left out of income as transfers, with no other side in sight. Home asks
// about them. Setting a category on one, Transfer included, or a rule for its merchant settles it.
export function uncounted(db, month, today, gaps = []) {
  const rows = db.prepare(`SELECT transaction_id, date, who, amount, account_name FROM tx WHERE cat = 'TRANSFER' AND account_type = 'depository'
    AND amount <= -50 AND NOT overridden AND NOT ruled AND NOT pending AND substr(date, 1, 7) = ? AND date <= ? ORDER BY date DESC`).all(month, today);
  if (!rows.length) return rows;
  const found = transferPairs(db, `${month}-01`, `${shiftMonth(month, 1)}-01`, gaps);
  return rows.filter((t) => !found.has(t.transaction_id));
}

// Money in a cash account's balance that the bank hasn't listed as a transaction yet. Many banks send Plaid no pending
// transactions, so a deposit moves the balance a day or more before it's listed. A balance plus every charge and minus
// every deposit up to that day comes to the same number on any day that's settled, so the number most common over the
// last 30 days is the settled one, and the difference from it now is what's missing. Amounts use Plaid's sign.
// It stays quiet when it can't tell: fewer than 5 matching days, none in the last 10 (the number moved for good), a
// connection whose last sync failed, or an account that lists nothing, pending transactions, or ones dated ahead, which
// may or may not be in the balance already.
export function unlisted(db, today = localDate()) {
  const c = (v) => Math.round(v * 100);
  const out = [];
  for (const a of db.prepare(`SELECT a.account_id, a.name, a.mask, a.current FROM accounts a JOIN items i USING (item_id)
      WHERE a.type = 'depository' AND a.closed_at IS NULL AND a.current IS NOT NULL AND i.last_error IS NULL`).all()) {
    const tx = db.prepare("SELECT date, amount, pending FROM transactions WHERE account_id = ?").all(a.account_id);
    if (!tx.length || tx.some((t) => t.pending || t.date > today)) continue;
    const settled = (balance, upTo) => tx.reduce((t, x) => x.date <= upTo ? t + c(x.amount) : t, c(balance));
    const days = db.prepare("SELECT date, current FROM balances WHERE account_id = ? AND date >= ? AND date < ? ORDER BY date").all(a.account_id, addDays(today, -30), today)
      .map((b) => ({ date: b.date, v: settled(b.current, b.date) }));
    const seen = new Map();
    for (const d of days) seen.set(d.v, { n: (seen.get(d.v)?.n ?? 0) + 1, last: d.date });
    const [base, best] = [...seen].sort(([, x], [, y]) => y.n - x.n || (x.last < y.last ? 1 : -1))[0] ?? [];
    if (!best || best.n < 5 || best.last < addDays(today, -10)) continue;
    const now = settled(a.current, today);
    if (Math.abs(now - base) < 100) continue;
    // Dated the first of the days in a row that have come to today's number.
    let date = today;
    for (const d of days.reverse()) { if (d.v !== now) break; date = d.date; }
    out.push({ account_id: a.account_id, account_name: a.name, account_mask: a.mask, amount: (base - now) / 100, date });
  }
  const found = out.length ? transferPairs(db, addDays(today, -30), today, out) : null;
  for (const u of out) u.transfer = found.has(`gap:${u.account_id}`);
  return out;
}

export function transactions(db, { q, account, cat, month, limit = 100, offset = 0 }, today = localDate()) {
  const where = [], args = [];
  if (q) {
    // A search matches the name or merchant ignoring case, spaces, and punctuation. An amount, signed or not ("6.75",
    // "-$250"), matches that amount in or out, and a whole number ("105") any amount in that dollar, $105.00 to $105.99.
    // Three or more letters that start a category's name ("groc") match that category. Commas split a search into
    // terms, and a transaction matching any one is listed ("apple, panera"), except in an amount written "$1,250". In a
    // list that takes a $ or cents ("rent, $1,250"), since "40,250, rent" may be three terms.
    const terms = /^[-+\u2212]?\$?\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(q.trim()) ? [q]
      : q.replace(/(?<=^|,)\s*[-+\u2212]?(\$\d{1,3}(,\d{3})+(\.\d{1,2})?|\d{1,3}(,\d{3})+\.\d{1,2})\s*(?=,|$)/g, (m) => m.replace(/,/g, "")).split(",");
    const any = [], a = [];
    for (const term of terms) {
      const s = squash(term), typed = term.trim(), t = typed.replace(/^[-+\u2212]?\$?/, "").replace(/,/g, "");
      // A number with a $, a sign, or cents can only be an amount, so it isn't looked for in names: many hold a store
      // number, and a virtual card charge's name holds its date.
      const onlyAmount = /^(\d+(\.\d{1,2})?|\.\d{1,2})$/.test(t) && /[-+\u2212$.]/.test(typed);
      if (s && !onlyAmount) { any.push("squash(name) LIKE ?", "squash(merchant_name) LIKE ?"); a.push(`%${s}%`, `%${s}%`); }
      if (/^\d+$/.test(t)) { any.push("(abs(round(amount, 2)) >= ? AND abs(round(amount, 2)) < ?)"); a.push(Number(t), Number(t) + 1); }
      else if (/^\d+\.\d{1,2}$|^\.\d{1,2}$/.test(t)) { any.push("abs(round(amount, 2)) = ?"); a.push(Number(t)); }
      const cats = s.length >= 3 ? Object.keys(LABELS).filter((c) => squash(LABELS[c]).startsWith(s)) : [];
      if (cats.length) { any.push(`cat IN (${cats.map(() => "?").join(",")})`); a.push(...cats); }
    }
    if (any.length) { where.push(`(${any.join(" OR ")})`); args.push(...a); }
  }
  if (account) { where.push("account_id = ?"); args.push(account); }
  if (cat) { where.push("cat = ?"); args.push(cat); }
  if (month) { where.push("substr(date, 1, 7) = ?"); args.push(month); }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = db.prepare(`SELECT count(*) n, ${SUM()} s FROM tx ${w}`).get(...args);
  const rows = db.prepare(`SELECT transaction_id, date, who, name, amount, pending, cat, overridden, ruled, account_name, account_mask, account_id, logo
                           FROM tx ${w} ORDER BY date DESC, transaction_id LIMIT ? OFFSET ?`).all(...args, Math.min(+limit || 100, 500), +offset || 0);
  // Unlisted money has no name or category to match, so it's only in a list that isn't searching for one.
  const waiting = q || cat || +offset ? [] : unlisted(db, today).filter((u) => (!account || u.account_id === account) && (!month || monthOf(u.date) === month));
  return { total: total.n, sum: total.s, rows, unlisted: waiting };
}

// A request with bad values: the server answers 400 with the message.
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

export function setCategory(db, { transaction_id, category, merchant }) {
  const t = db.prepare("SELECT mkey FROM tx WHERE transaction_id = ?").get(transaction_id);
  if (!t) throw bad("No such transaction");
  if (category && !LABELS[category]) throw bad("Unknown category");
  if (merchant) {
    // A merchant rule covers its past and future transactions, so single overrides on that merchant are dropped.
    if (category) db.prepare("INSERT OR REPLACE INTO rules VALUES (?, ?, ?)").run(t.mkey, category, new Date().toISOString());
    else db.prepare("DELETE FROM rules WHERE merchant = ?").run(t.mkey);
    db.prepare("DELETE FROM overrides WHERE transaction_id IN (SELECT transaction_id FROM tx WHERE mkey = ?)").run(t.mkey);
  } else if (category) db.prepare("INSERT OR REPLACE INTO overrides VALUES (?, ?)").run(transaction_id, category);
  else db.prepare("DELETE FROM overrides WHERE transaction_id = ?").run(transaction_id);
  return { ok: true };
}

// Sets one budget. monthly null or "" removes it. A field left out keeps its saved value, so the amount and each option
// can change on their own. reset starts rollover over from this month. Everything else is monthly, with no rollover.
export function setBudget(db, { category, monthly, every, start, rollover, reset } = {}, today = localDate()) {
  const other = category === EVERYTHING_ELSE;
  if (!other && (!LABELS[category] || NOT_SPENDING.includes(category))) throw bad("Unknown category");
  if (monthly === null || monthly === "") {
    db.prepare("DELETE FROM budgets WHERE category = ?").run(category);
    return { ok: true };
  }
  const was = db.prepare("SELECT monthly, every, start, rollover_from FROM budgets WHERE category = ?").get(category);
  let amount = was?.monthly, e = was?.every ?? 1, s = was?.start ?? monthOf(today), from = was?.rollover_from ?? null;
  if (monthly !== undefined) {
    const v = Number(monthly);
    if (!Number.isFinite(v) || v < 0) throw bad("Budget must be a positive number");
    amount = cents(v);
  }
  if (amount == null) throw bad("Set an amount for this budget first");
  if (every !== undefined) {
    e = Number(every);
    if (!REPEATS.includes(e)) throw bad("A budget repeats every 1, 2, 3, 6, or 12 months, or falls in one month");
  }
  if (start !== undefined) {
    if (!isMonth(start)) throw bad("The start is a month, like 2026-11");
    s = start;
  }
  if (rollover !== undefined) from = rollover ? from ?? monthOf(today) : null;
  if (reset && from) from = monthOf(today);
  if (e !== 1 || other) from = null;
  if (other) e = 1;
  db.prepare("INSERT OR REPLACE INTO budgets (category, monthly, every, start, rollover_from) VALUES (?, ?, ?, ?, ?)").run(category, amount, e, s, from);
  return { ok: true };
}

// Goals: an amount for one account to reach, tracked from its balance. A cash or investment account saves up to the
// target. A card or loan pays down to it, measured from what it owed when the goal was set. One goal per account,
// so two goals never count the same money.
const DEBT = new Set(["credit", "loan"]);
export function goals(db, today = localDate()) {
  const month = monthOf(today);
  return db.prepare(`SELECT g.id, g.name, g.target, g.by_month, g.start_balance, g.created_at, g.account_id, a.name account_name, a.mask account_mask,
      a.type, a.current, a.closed_at FROM goals g LEFT JOIN accounts a ON a.account_id = g.account_id ORDER BY g.id`).all().map((g) => {
    const debt = DEBT.has(g.type), bal = g.closed_at ? null : g.current;
    // done: how far along, in dollars, out of total: the whole distance.
    let done = null, total = null;
    if (bal != null && debt) { total = Math.max(0, (g.start_balance ?? bal) - g.target); done = Math.min(total, Math.max(0, (g.start_balance ?? bal) - bal)); }
    else if (bal != null) { total = g.target; done = Math.min(total, Math.max(0, bal)); }
    const left = bal == null ? null : debt ? Math.max(0, bal - g.target) : Math.max(0, g.target - bal);
    const reached = left === 0;
    const months = g.by_month ? monthsBetween(month, g.by_month) + 1 : null;
    return { ...g, debt, balance: bal, done, total, left, reached,
      // Per month to finish on time, counting this month: what's left over the months through the target month.
      per_month: !reached && left != null && months > 0 ? cents(left / months) : null, late: !reached && months != null && months <= 0 };
  });
}

// Adds a goal, or changes one (id), or removes one (id and remove).
export function setGoal(db, { id, name, account_id, target, by_month, remove } = {}) {
  const was = id != null ? db.prepare("SELECT * FROM goals WHERE id = ?").get(Number(id)) : null;
  if (id != null && !was) throw bad("No such goal");
  if (remove) { db.prepare("DELETE FROM goals WHERE id = ?").run(was.id); return { ok: true }; }
  const clean = String(name ?? "").replace(/\s+/g, " ").trim();
  if (!clean) throw bad("Give the goal a name");
  if (clean.length > 40) throw bad("Keep the name to 40 characters");
  const acct = db.prepare("SELECT account_id, type, current, closed_at FROM accounts WHERE account_id = ?").get(String(account_id ?? ""));
  if (!acct || (acct.closed_at && acct.account_id !== was?.account_id)) throw bad("Pick an open account");
  const t = Number(target);
  if (target === "" || target == null || !Number.isFinite(t) || t < 0) throw bad("The target is an amount, like 5000");
  if (!DEBT.has(acct.type) && t <= 0) throw bad("A savings goal needs an amount above $0");
  if (by_month != null && by_month !== "" && !isMonth(by_month)) throw bad("The date is a month, like 2027-03");
  const other = db.prepare("SELECT name FROM goals WHERE account_id = ? AND id IS NOT ?").get(acct.account_id, was?.id ?? null);
  if (other) throw bad(`That account already has a goal, ${other.name}. Each account can hold one.`);
  // A pay-down goal measures from what the account owed when the goal was set, or moved to this account.
  const start = was && was.account_id === acct.account_id ? was.start_balance : acct.current;
  const by = by_month || null;
  if (was) db.prepare("UPDATE goals SET name = ?, account_id = ?, target = ?, by_month = ?, start_balance = ? WHERE id = ?").run(clean, acct.account_id, cents(t), by, start, was.id);
  else db.prepare("INSERT INTO goals (name, account_id, target, by_month, start_balance, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(clean, acct.account_id, cents(t), by, start, new Date().toISOString());
  return { ok: true };
}

// The overview for one month. For the current month, "so far" means through today, and last month is compared
// through the same day. A past month is shown whole.
export function summary(db, today = localDate(), month = monthOf(today)) {
  const current = month === monthOf(today);
  const days = daysIn(month);
  const day = current ? Number(today.slice(8, 10)) : days;
  const end = `${month}-${pad2(day)}`;
  const prev = shiftMonth(month, -1);
  const prevSameDay = `${prev}-${pad2(Math.min(day, daysIn(prev)))}`;
  const income = db.prepare(`SELECT ${SUM("-")} v FROM tx WHERE ${INCOME_WHERE} AND substr(date, 1, 7) = ? AND date <= ?`).get(month, today).v;
  const recent = transactions(db, { month: current ? undefined : month, limit: 8 }, today);
  const rows = budgets(db, month, today), other = everythingElse(db, month, today, rows);
  const first = db.prepare("SELECT min(date) d FROM transactions").get().d;
  return {
    today, month, current, day, days,
    // False for a month before the first transaction: nothing was recorded then, which is not the same as $0.
    hasData: !!first && monthOf(first) <= month,
    netWorth: netWorth(db),
    netWorthHistory: netWorthHistory(db, 365, today),
    spent: spentBetween(db, `${month}-01`, end),
    spentLastMonthSoFar: spentBetween(db, `${prev}-01`, prevSameDay),
    spentLastMonth: spentBetween(db, `${prev}-01`, `${prev}-31`),
    income,
    // Budgets due this month, with Everything else last when it has an amount; budgets due another month; and
    // categories with no budget, which make up Everything else along with the ones not due.
    budgets: [...rows.filter((b) => b.budget != null && b.due), ...(other.budget != null ? [other] : [])],
    later: rows.filter((b) => b.budget != null && !b.due),
    unset: rows.filter((b) => b.budget == null),
    everythingElse: other,
    categories: byCategory(db, month, today),
    upcoming: upcoming(db, today, 14),
    bills: recurring(db).filter((r) => r.direction === "outflow" && r.is_active && !r.is_transfer),
    recent: recent.rows,
    unlisted: current ? recent.unlisted : [],
    uncounted: uncounted(db, month, today, current ? recent.unlisted : []),
    history: history(db, 12, monthOf(today), today),
  };
}

// Alerts for the daily Discord post. Each key is sent once, so a quiet day posts nothing.
export function dailyAlerts(db, { today = localDate(), bigCharge = 200, priceAlerts = true } = {}) {
  const out = [];
  const sent = db.prepare("SELECT 1 FROM alerts_sent WHERE key = ?");
  const add = (key, text) => { if (!sent.get(key)) out.push({ key, text }); };
  const week = (() => { const d = new Date(today + "T12:00:00"); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return localDate(d); })();
  for (const it of db.prepare("SELECT item_id, institution_name, last_error FROM items WHERE last_error IS NOT NULL").all()) {
    // A broken connection repeats once a week until it's fixed.
    add(`broken:${it.item_id}:${week}`, `${it.institution_name} isn't syncing: ${it.last_error.split("\n")[0]}. Open tally's Accounts page to fix it.`);
  }
  // Ten days back, not three: a bank can post a charge days after its date. Each charge alerts once, by its id.
  const since = localDate(new Date(new Date(today + "T12:00:00").getTime() - 10 * 864e5));
  for (const t of db.prepare(`SELECT transaction_id, date, who, amount, account_name FROM tx WHERE ${SPEND_WHERE} AND pending = 0 AND amount >= ? AND date >= ? ORDER BY date`).all(bigCharge, since)) {
    add(`big:${t.transaction_id}`, `Large charge: $${t.amount.toFixed(2)} at ${t.who} on ${t.date} (${t.account_name}).`);
  }
  // A subscription that costs more, once per increase, when that charge is from the last 45 days.
  if (priceAlerts) {
    const recent = localDate(new Date(new Date(today + "T12:00:00").getTime() - 45 * 864e5));
    for (const r of recurring(db)) {
      if (r.is_active && r.price_up && r.price_up.date >= recent) {
        add(`price:${r.stream_id}:${r.price_up.date}`, `${r.name ?? r.who} went up from $${r.price_up.from.toFixed(2)} to $${r.price_up.to.toFixed(2)} (charged ${r.price_up.date}).`);
      }
    }
  }
  const month = monthOf(today), rows = budgets(db, month, today);
  for (const b of [...rows.filter((r) => r.budget != null && r.due), everythingElse(db, month, today, rows)]) {
    if (b.limit != null && b.spent > b.limit + 0.005) {
      add(`budget:${b.category}:${month}`, `${b.label} is over budget: $${b.spent.toFixed(0)} of $${b.limit.toFixed(0)} this month.`);
    }
  }
  for (const g of goals(db, today)) {
    // Keyed with created_at too: SQLite can give a removed goal's id to the next one.
    if (g.reached) add(`goal:${g.id}:${g.created_at}`, `Goal reached: ${g.name}. ${g.account_name} ${g.debt ? "owes" : "has"} $${g.balance.toFixed(0)}.`);
  }
  return out;
}

export function markSent(db, keys) {
  const st = db.prepare("INSERT OR IGNORE INTO alerts_sent VALUES (?, ?)");
  for (const k of keys) st.run(k, new Date().toISOString());
}

// Weekly payouts by the week the work happened (Monday to Sunday), for gig work that pays on its own schedule.
// Off unless a sources file exists (~/.config/tally/payouts.mjs, or TALLY_PAYOUTS). That file's default export takes
// the helpers below and returns { key: { institution, match(t), workDate(t) } }: institution is the Plaid item's name
// (or null for any bank), match picks the payout transactions, and workDate says which day the work happened.
// A week before a source's first transaction is unknown, not $0, and is left out.
const TZ = "America/New_York";
const mondayOf = (date) => {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};
export const addDays = (date, n) => { const d = new Date(date + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const easternDate = (iso, minusHours = 0) => new Date(new Date(iso).getTime() - minusHours * 3600e3).toLocaleDateString("en-CA", { timeZone: TZ });

export function payouts(db, payoutSources = {}) {
  const rows = db.prepare(`SELECT t.date, t.name, t.merchant_name, t.amount, t.category, t.pending, json_extract(t.raw, '$.datetime') datetime,
      i.institution_name inst, a.type account_type
    FROM transactions t JOIN items i USING (item_id) JOIN accounts a ON a.account_id = t.account_id
    WHERE t.amount < 0 AND a.type = 'depository'`).all();
  const first = new Map(db.prepare(`SELECT i.institution_name inst, min(t.date) d FROM transactions t JOIN items i USING (item_id) GROUP BY 1`).all().map((r) => [r.inst, r.d]));
  const weeks = {}, sources = {};
  for (const [key, src] of Object.entries(payoutSources)) {
    const mine = rows.filter((t) => (src.institution ? t.inst === src.institution : true) && src.match(t));
    const start = src.institution ? first.get(src.institution) : mine.map((t) => first.get(t.inst)).sort()[0];
    if (!start) continue;
    // The first full week after the source's history begins.
    const from = mondayOf(addDays(start, 6));
    sources[key] = { account: src.institution ?? "deposits into your bank", from };
    for (const t of mine) {
      const wk = mondayOf(src.workDate(t));
      if (wk < from) continue;
      (weeks[wk] ??= {})[key] = Math.round(((weeks[wk][key] ?? 0) - t.amount) * 100) / 100;
    }
  }
  return { sources, weeks };
}
