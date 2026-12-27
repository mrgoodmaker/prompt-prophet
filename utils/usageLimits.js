// utils/usageLimits.js
// Daily caps that protect the AI bill. Counts reset at midnight UTC.
// Counts live in the Redis (KV) store. If it can't be reached, each server keeps
// its own counts and a much lower site-wide cap applies.

export const LIMITS = {
  promptsPerEmail: 5, // the free plan's promise on the page
  briefsPerEmail: 15,
  requestsPerVisitor: 30,
  requestsSiteWide: 200,
  requestsSiteWideNoStore: 20,
};

const memory = new Map();

function today() {
  return new Date().toISOString().slice(0, 10);
}

async function redis(command, key, ...args) {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error("KV store is not configured");
  const path = [command, key, ...args].map(encodeURIComponent).join("/");
  const response = await fetch(`${url}/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error(`KV store returned ${response.status}`);
  return (await response.json()).result;
}

function bumpMemory(key, by) {
  if (memory.size > 5000) memory.clear();
  const count = Math.max((memory.get(key) || 0) + by, 0);
  memory.set(key, count);
  return count;
}

async function bump(key) {
  try {
    const count = Number(await redis("incr", key));
    if (count === 1) await redis("expire", key, 172800);
    return { key, count, stored: true };
  } catch (error) {
    console.error("Usage limit store unavailable:", error.message);
    return { key, count: bumpMemory(key, 1), stored: false };
  }
}

async function undo({ key, stored }) {
  if (!stored) return bumpMemory(key, -1);
  await redis("decr", key).catch((e) => console.error("Usage undo failed:", e.message));
}

// How many finished prompts this email has used today. Never throws.
export async function promptsUsedToday(email) {
  const key = `pp_daily:${email}:${today()}`;
  try {
    return Number(await redis("get", key)) || 0;
  } catch (error) {
    console.error("Usage limit store unavailable:", error.message);
    return memory.get(key) || 0;
  }
}

export function cleanEmail(email) {
  if (typeof email !== "string") return null;
  const value = email.toLowerCase().trim();
  return value.length <= 254 && /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(value) ? value : null;
}

// Counts the request first, then checks, so simultaneous requests can't slip past.
export async function claimUse({ email, visitor, layer }) {
  const day = today();
  const personal =
    layer === 2
      ? { key: `pp_daily:${email}:${day}`, limit: LIMITS.promptsPerEmail, reason: "email" }
      : { key: `pp_brief:${email}:${day}`, limit: LIMITS.briefsPerEmail, reason: "email" };
  const rules = [
    personal,
    { key: `pp_visitor:${visitor}:${day}`, limit: LIMITS.requestsPerVisitor, reason: "visitor" },
    { key: `pp_site:${day}`, limit: LIMITS.requestsSiteWide, reason: "site" },
  ];
  const claims = [];
  const release = () => Promise.all(claims.map(undo));
  for (const rule of rules) {
    const claim = await bump(rule.key);
    claims.push(claim);
    const limit =
      rule.reason === "site" && !claim.stored ? LIMITS.requestsSiteWideNoStore : rule.limit;
    if (claim.count > limit) {
      await release();
      return { allowed: false, reason: rule.reason };
    }
  }
  return { allowed: true, count: claims[0].count, release };
}

// The real number of prompts delivered. Used for the owner's log only.
export async function countDelivered() {
  try {
    return Number(await redis("incr", "pp_global_count"));
  } catch {
    return null;
  }
}
