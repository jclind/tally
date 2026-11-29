import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";

// The daily job's secret. tally has no login, so every device that can open the page can also call its API. The two
// routes only the daily job uses hand out the Discord webhook and mark alerts sent, so they ask for a secret no page
// has. It is 32 random bytes in a file beside the Plaid keys. The server makes the file when it starts, and
// bin/daily.mjs reads it on every run. Deleting the file and restarting tally makes a new one.
export const JOB_SECRET_FILE = process.env.TALLY_JOB_SECRET || join(homedir(), ".config/tally/job-secret");
export const JOB_HEADER = "x-tally-job-secret";

// The secret in the file, or null when the file is missing or holds anything else.
export function readJobSecret(file = JOB_SECRET_FILE) {
  try {
    const s = readFileSync(file, "utf8").trim();
    return /^[0-9a-f]{64}$/.test(s) ? s : null;
  } catch { return null; }
}

// The server's side: read the secret, making the file first when there isn't a good one. Mode 600 either way.
export function jobSecret(file = JOB_SECRET_FILE) {
  let secret = readJobSecret(file);
  if (!secret) {
    secret = randomBytes(32).toString("hex");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, secret, { mode: 0o600 });
  }
  chmodSync(file, 0o600);
  return secret;
}

// Whether a request carries the secret. Both sides are hashed first, so the compare takes the same time for any
// header, whatever its length.
export function sameSecret(sent, secret) {
  if (typeof sent !== "string" || !secret) return false;
  const hash = (s) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(sent), hash(secret));
}
