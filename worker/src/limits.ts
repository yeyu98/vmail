export const MAX_API_KEYS = 3;
export const DEFAULT_MAX_ACTIVE_MAILBOXES = 100;
export const MAILBOX_LIFETIME_MS = 24 * 60 * 60 * 1000;
// Messages of account-owned mailboxes stay this long, so a restored mailbox gets its mail back.
// Mailboxes nobody can restore keep the 24-hour retention.
export const EMAIL_RETENTION_DAYS = 14;
export const UNOWNED_EMAIL_RETENTION_MS = MAILBOX_LIFETIME_MS;
// Stored message bodies are trimmed oldest-first once they exceed this budget.
export const DEFAULT_MAX_EMAIL_STORAGE_MB = 2000;
export const GLOBAL_SHARDS = 16;
export function positive(value: string | undefined, fallback: number) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}
export function shardLimit(total: number, shard: number) {
  return (
    Math.floor(total / GLOBAL_SHARDS) + (shard < total % GLOBAL_SHARDS ? 1 : 0)
  );
}
export type Rule = { key: string; max: number; seconds: number };
export type Decision = {
  allowed: boolean;
  remaining: number;
  retryAfter: number;
};
