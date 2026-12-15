import { EMAIL_RETENTION_DAYS, UNOWNED_EMAIL_RETENTION_MS } from "./limits";

const HOUR = 3_600_000;
const SIZE =
  "COALESCE(LENGTH(CAST(html AS BLOB)), 0) + COALESCE(LENGTH(CAST(text AS BLOB)), 0)";

/**
 * 定时清理邮件，返回删除的行数。
 * - 登录账户的邮箱保留 EMAIL_RETENTION_DAYS 天，邮箱过期后恢复时邮件还在；
 * - 其余邮箱过期后没人能再读取，仍按 24 小时清理。
 */
export async function purgeExpiredEmails(db: D1Database, now = Date.now()) {
  const result = await db
    .prepare(
      `DELETE FROM emails WHERE id IN (
         SELECT e.id FROM emails e
         WHERE e.created_at < ?
            OR (e.created_at < ? AND NOT EXISTS (
                  SELECT 1 FROM mailboxes m WHERE m.address = e.message_to AND COALESCE(m.user_id, '') != ''))
         ORDER BY e.created_at LIMIT 5000)`,
    )
    .bind(
      Math.floor((now - EMAIL_RETENTION_DAYS * 24 * HOUR) / 1000),
      Math.floor((now - UNOWNED_EMAIL_RETENTION_MS) / 1000),
    )
    .run();
  return result.meta.changes;
}

/**
 * 正文总量超过预算时，从最旧的邮件起剥离正文，只保留发件人、主题等摘要。返回剥离的行数。
 * 每次最多处理 2000 封，剩余的留给下一轮。
 */
export async function trimEmailBodies(
  db: D1Database,
  budget: number,
  now = Date.now(),
) {
  const used = await db
    .prepare(
      `SELECT COALESCE(SUM(size), 0) AS bytes FROM (SELECT ${SIZE} AS size FROM emails)`,
    )
    .first<{ bytes: number }>();
  const excess = (used?.bytes ?? 0) - budget;
  if (excess <= 0) return 0;
  const result = await db
    .prepare(
      `UPDATE emails SET html = NULL, text = NULL, updated_at = ? WHERE id IN (
         SELECT id FROM (
           SELECT id, size, SUM(size) OVER (ORDER BY created_at, id) AS total FROM (
             SELECT id, created_at, ${SIZE} AS size FROM emails WHERE html IS NOT NULL OR text IS NOT NULL))
         WHERE total - size < ? LIMIT 2000)`,
    )
    .bind(Math.floor(now / 1000), excess)
    .run();
  return result.meta.changes;
}
