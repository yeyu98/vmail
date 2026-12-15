import { count, desc, asc, eq, and, inArray, lt, sql, or } from "drizzle-orm";
// fix: 将数据库类型从 LibSQLDatabase 更改为 DrizzleD1Database，以匹配 Cloudflare D1
import { DrizzleD1Database } from "drizzle-orm/d1";
// refactor: 更新 schema 的导入路径
import { emails, InsertEmail, apiKeys, InsertApiKey, mailboxes, InsertMailbox, siteStats, SiteStats, dailyStats, DailyStats, apiRateLimits } from "./schema";
import { extractHighlights, type EmailLink } from "../email-highlights";

export async function insertEmail(db: DrizzleD1Database, email: InsertEmail) {
  try {
    await db.insert(emails).values(email).execute();
  } catch (e) {
    throw e;
  }
}

export async function getEmails(db: DrizzleD1Database) {
  try {
    return await db.select().from(emails).execute();
  } catch (e) {
    return [];
  }
}

// 函数重命名：将 getEmail 重命名为 findEmailById 以匹配 worker 中的调用
export async function findEmailById(db: DrizzleD1Database, id: string) {
  try {
    const result = await db
      .select()
      .from(emails)
      .where(and(eq(emails.id, id)))
      .execute();
    if (result.length != 1) {
      return null;
    }
    return result[0];
  } catch (e) {
    return null;
  }
}

// 该函数已不再需要，因为密码现在是邮箱地址的加密版本
// export async function getEmailByPassword(db: DrizzleD1Database, id: string) {
// ...
// }

export async function getEmailsByMessageTo(
  db: DrizzleD1Database,
  messageTo: string,
  limit?: number,
) {
  try {
    let query = db
      .select()
      .from(emails)
      .where(eq(emails.messageTo, messageTo))
      .orderBy(desc(emails.createdAt));

    if (limit && limit > 0) {
      query = query.limit(limit) as typeof query;
    }

    return await query.execute();
  } catch (e) {
    return [];
  }
}

export async function getMailboxMetaByAddress(db: DrizzleD1Database, address: string) {
  const rows = await db.select({id: emails.id, createdAt: emails.createdAt}).from(emails).where(eq(emails.messageTo, address)).orderBy(desc(emails.createdAt), desc(emails.id)).limit(1);
  return { latestEmailId: rows[0]?.id ?? null, latestEmailCreatedAt: rows[0]?.createdAt.toISOString() ?? null };
}

export async function getEmailsCount(db: DrizzleD1Database) {
  try {
    const res = await db.select({ count: count() }).from(emails);
    return res[0]?.count;
  } catch (e) {
    return 0;
  }
}

// 新增函数：添加 worker 中缺失的 deleteEmails 函数
export async function deleteEmails(db: DrizzleD1Database, ids: string[]) {
    if (!ids || ids.length === 0) {
        return { count: 0 };
    }
    try {
        const result = await db.delete(emails).where(inArray(emails.id, ids));
        return { count: result.meta.changes };
    } catch (e) {
        console.error(e);
        return { count: 0 };
    }
}

// ==================== API Key 相关函数 ====================

/**
 * 通过 API Key 值查找记录
 */
export async function findApiKeyByKey(db: DrizzleD1Database, key: string) {
  try {
    const result = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.key, key))
      .execute();
    return result.length === 1 ? result[0] : null;
  } catch (e) {
    console.error('findApiKeyByKey error:', e);
    return null;
  }
}

/**
 * 更新 API Key 最后使用时间
 */
export async function updateApiKeyLastUsed(db: DrizzleD1Database, id: string) {
  try {
    await db
      .update(apiKeys)
      .set({ lastUsedAt: new Date(), updatedAt: new Date() })
      .where(eq(apiKeys.id, id))
      .execute();
  } catch (e) {
    console.error('updateApiKeyLastUsed error:', e);
  }
}

/**
 * 创建 API Key
 */
export async function insertApiKey(db: DrizzleD1Database, apiKey: InsertApiKey) {
  try {
    await db.insert(apiKeys).values(apiKey).execute();
    return apiKey;
  } catch (e) {
    console.error('insertApiKey error:', e);
    return null;
  }
}

// ==================== Mailbox 相关函数 ====================

/**
 * 创建邮箱
 */
export async function insertMailbox(db: DrizzleD1Database, mailbox: InsertMailbox) {
  try {
    await db.insert(mailboxes).values(mailbox).execute();
    return mailbox;
  } catch (e) {
    console.error('insertMailbox error:', e);
    throw e;
  }
}

/**
 * 通过 ID 查找邮箱
 */
export async function findMailboxById(db: DrizzleD1Database, id: string) {
  try {
    const result = await db
      .select()
      .from(mailboxes)
      .where(eq(mailboxes.id, id))
      .execute();
    return result.length === 1 ? result[0] : null;
  } catch (e) {
    console.error('findMailboxById error:', e);
    return null;
  }
}

/**
 * 通过邮箱地址查找邮箱
 */
export async function findMailboxByAddress(db: DrizzleD1Database, address: string) {
  try {
    const result = await db
      .select()
      .from(mailboxes)
      .where(eq(mailboxes.address, address))
      .execute();
    return result.length === 1 ? result[0] : null;
  } catch (e) {
    console.error('findMailboxByAddress error:', e);
    return null;
  }
}

/**
 * 验证码与关键链接在收信时提取。提取功能上线前入库的邮件这两个字段为 NULL：
 * 首次读到时补算并写回，之后不再重算。补算失败不影响读取。
 */
type HighlightRow = {
  id: string;
  codes: string[] | null;
  links: EmailLink[] | null;
  subject?: string | null;
  text?: string | null;
  html?: string | null;
};
export async function fillHighlights(db: DrizzleD1Database, rows: HighlightRow[]) {
  const pending = rows.filter((row) => row.codes === null && row.links === null);
  if (!pending.length) return;
  try {
    const bare = pending.filter((row) => !("html" in row));
    const bodies = bare.length
      ? new Map(
          (
            await db
              .select({ id: emails.id, subject: emails.subject, text: emails.text, html: emails.html })
              .from(emails)
              .where(inArray(emails.id, bare.map((row) => row.id)))
          ).map((body) => [body.id, body]),
        )
      : new Map();
    const updates = [];
    for (const row of pending) {
      // 只把提取结果写回摘要行，正文不能跟着进入列表响应
      const source = "html" in row ? row : bodies.get(row.id);
      const highlights = source
        ? extractHighlights(source)
        : { codes: [], links: [] };
      row.codes = highlights.codes;
      row.links = highlights.links;
      updates.push(db.update(emails).set(highlights).where(eq(emails.id, row.id)));
    }
    const [first, ...rest] = updates;
    if (first) await db.batch([first, ...rest]);
  } catch (e) {
    console.error("fillHighlights error:", e);
  }
}

/**
 * 获取邮箱的邮件列表（带分页）
 */
export async function getMailboxMessages(db: DrizzleD1Database, address: string, options: {limit: number; cursor?: string}) {
  let boundary;
  if (options.cursor) {
    if (options.cursor.length > 512) throw new Error('Invalid cursor');
    const cursor = JSON.parse(atob(options.cursor));
    if (!Number.isFinite(cursor.time) || typeof cursor.id !== 'string' || cursor.id.length > 128) throw new Error('Invalid cursor');
    const date = new Date(cursor.time);
    boundary = or(lt(emails.createdAt, date), and(eq(emails.createdAt, date), lt(emails.id, cursor.id)));
  }
  const rows = await db.select({id: emails.id, from: emails.from, subject: emails.subject, receivedAt: emails.createdAt, preview: sql<string>`substr(${emails.text}, 1, 100)`, codes: emails.codes, links: emails.links})
    .from(emails).where(and(eq(emails.messageTo, address), boundary)).orderBy(desc(emails.createdAt), desc(emails.id)).limit(options.limit + 1);
  const data = rows.slice(0, options.limit), last = data.at(-1);
  await fillHighlights(db, data);
  return { data, pagination: { limit: options.limit, nextCursor: rows.length > options.limit && last ? btoa(JSON.stringify({time: last.receivedAt.getTime(), id: last.id})) : null } };
}

/**
 * 获取特定邮箱的特定邮件（验证所属关系）
 */
export async function findMailboxMessage(
  db: DrizzleD1Database,
  address: string,
  messageId: string
) {
  try {
    const result = await db
      .select()
      .from(emails)
      .where(and(eq(emails.id, messageId), eq(emails.messageTo, address)))
      .execute();
    if (result.length !== 1) return null;
    await fillHighlights(db, result);
    return result[0];
  } catch (e) {
    console.error('findMailboxMessage error:', e);
    return null;
  }
}

/**
 * 删除特定邮箱的特定邮件（验证所属关系）
 */
export async function deleteMailboxMessage(
  db: DrizzleD1Database,
  address: string,
  messageId: string
) {
  try {
    const result = await db
      .delete(emails)
      .where(and(eq(emails.id, messageId), eq(emails.messageTo, address)))
      .execute();
    return result.meta.changes > 0;
  } catch (e) {
    console.error('deleteMailboxMessage error:', e);
    return false;
  }
}

/**
 * 获取邮箱的邮件数量
 */
export async function getMailboxMessageCount(
  db: DrizzleD1Database,
  address: string
) {
  try {
    const result = await db
      .select({ count: count() })
      .from(emails)
      .where(eq(emails.messageTo, address))
      .execute();
    return result[0]?.count || 0;
  } catch (e) {
    console.error('getMailboxMessageCount error:', e);
    return 0;
  }
}

/**
 * 删除过期的邮箱
 */
export async function deleteExpiredMailboxes(db: DrizzleD1Database) {
  try {
    const now = new Date();
    const result = await db
      .delete(mailboxes)
      .where(lt(mailboxes.expiresAt, now))
      .execute();
    return { count: result.meta.changes };
  } catch (e) {
    console.error('deleteExpiredMailboxes error:', e);
    return { count: 0 };
  }
}

// ==================== Site Stats 相关函数 ====================

const GLOBAL_STATS_ID = 'global';

/**
 * 获取站点统计数据
 */
export async function getSiteStats(db: DrizzleD1Database): Promise<SiteStats | null> {
  try {
    const result = await db
      .select()
      .from(siteStats)
      .where(eq(siteStats.id, GLOBAL_STATS_ID))
      .execute();
    return result.length === 1 ? result[0] : null;
  } catch (e) {
    console.error('getSiteStats error:', e);
    return null;
  }
}

/**
 * 初始化站点统计记录（如果不存在）
 */
export async function initSiteStats(db: DrizzleD1Database) {
  try {
    const existing = await getSiteStats(db);
    if (!existing) {
      await db.insert(siteStats).values({
        id: GLOBAL_STATS_ID,
        totalAddressesCreated: 0,
        totalEmailsReceived: 0,
        totalApiCalls: 0,
        totalApiKeysCreated: 0,
        updatedAt: new Date(),
      }).execute();
    }
  } catch (e) {
    console.error('initSiteStats error:', e);
  }
}

/**
 * 增加邮件接收计数
 */
export async function incrementEmailsReceived(db: DrizzleD1Database, amount: number = 1) {
  try {
    await initSiteStats(db);
    await db
      .update(siteStats)
      .set({
        totalEmailsReceived: sql`${siteStats.totalEmailsReceived} + ${amount}`,
        updatedAt: new Date(),
      })
      .where(eq(siteStats.id, GLOBAL_STATS_ID))
      .execute();
  } catch (e) {
    console.error('incrementEmailsReceived error:', e);
  }
}

/**
 * 增加邮箱地址创建计数
 */
export async function incrementAddressesCreated(db: DrizzleD1Database, amount: number = 1) {
  try {
    await initSiteStats(db);
    await db
      .update(siteStats)
      .set({
        totalAddressesCreated: sql`${siteStats.totalAddressesCreated} + ${amount}`,
        updatedAt: new Date(),
      })
      .where(eq(siteStats.id, GLOBAL_STATS_ID))
      .execute();
  } catch (e) {
    console.error('incrementAddressesCreated error:', e);
  }
}

/**
 * 增加 API Key 创建计数
 */
export async function incrementApiKeysCreated(db: DrizzleD1Database, amount: number = 1) {
  try {
    await initSiteStats(db);
    await db
      .update(siteStats)
      .set({
        totalApiKeysCreated: sql`${siteStats.totalApiKeysCreated} + ${amount}`,
        updatedAt: new Date(),
      })
      .where(eq(siteStats.id, GLOBAL_STATS_ID))
      .execute();
  } catch (e) {
    console.error('incrementApiKeysCreated error:', e);
  }
}

export async function incrementApiCalls(db: DrizzleD1Database, amount: number = 1) {
  try {
    await initSiteStats(db);
    await db
      .update(siteStats)
      .set({
        totalApiCalls: sql`${siteStats.totalApiCalls} + ${amount}`,
        updatedAt: new Date(),
      })
      .where(eq(siteStats.id, GLOBAL_STATS_ID))
      .execute();
  } catch (e) {
    console.error('incrementApiCalls error:', e);
  }
}

function getDateKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export async function getDailyStatsByDate(
  db: DrizzleD1Database,
  dateKey: string,
): Promise<DailyStats | null> {
  try {
    const result = await db
      .select()
      .from(dailyStats)
      .where(eq(dailyStats.date, dateKey))
      .execute();
    return result.length === 1 ? result[0] : null;
  } catch (e) {
    console.error("getDailyStatsByDate error:", e);
    return null;
  }
}

async function upsertDailyStatsField(
  db: DrizzleD1Database,
  field: "addressesCreated" | "emailsReceived" | "apiCalls" | "apiKeysCreated",
  amount: number,
  dateKey: string = getDateKey(),
) {
  const now = new Date();
  const updates: Partial<Record<typeof field | "updatedAt", any>> = {
    updatedAt: now,
    [field]: sql`${dailyStats[field]} + ${amount}`,
  };

  await db
    .insert(dailyStats)
    .values({
      date: dateKey,
      addressesCreated: field === "addressesCreated" ? amount : 0,
      emailsReceived: field === "emailsReceived" ? amount : 0,
      apiCalls: field === "apiCalls" ? amount : 0,
      apiKeysCreated: field === "apiKeysCreated" ? amount : 0,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: dailyStats.date,
      set: updates,
    })
    .execute();
}

export async function incrementDailyAddressesCreated(
  db: DrizzleD1Database,
  amount: number = 1,
  dateKey?: string,
) {
  try {
    await upsertDailyStatsField(db, "addressesCreated", amount, dateKey);
  } catch (e) {
    console.error("incrementDailyAddressesCreated error:", e);
  }
}

export async function incrementDailyEmailsReceived(
  db: DrizzleD1Database,
  amount: number = 1,
  dateKey?: string,
) {
  try {
    await upsertDailyStatsField(db, "emailsReceived", amount, dateKey);
  } catch (e) {
    console.error("incrementDailyEmailsReceived error:", e);
  }
}

export async function incrementDailyApiCalls(
  db: DrizzleD1Database,
  amount: number = 1,
  dateKey?: string,
) {
  try {
    await upsertDailyStatsField(db, "apiCalls", amount, dateKey);
  } catch (e) {
    console.error("incrementDailyApiCalls error:", e);
  }
}

export async function incrementDailyApiKeysCreated(
  db: DrizzleD1Database,
  amount: number = 1,
  dateKey?: string,
) {
  try {
    await upsertDailyStatsField(db, "apiKeysCreated", amount, dateKey);
  } catch (e) {
    console.error("incrementDailyApiKeysCreated error:", e);
  }
}

export async function incrementAndGetApiRateWindowCount(
  db: DrizzleD1Database,
  apiKeyId: string,
  windowStartEpochSec: number,
): Promise<number> {
  try {
    const result = await db
      .insert(apiRateLimits)
      .values({
        apiKeyId,
        windowStartEpochSec,
        requestCount: 1,
      })
      .onConflictDoUpdate({
        target: [apiRateLimits.apiKeyId, apiRateLimits.windowStartEpochSec],
        set: {
          requestCount: sql`${apiRateLimits.requestCount} + 1`,
        },
      })
      .returning({ requestCount: apiRateLimits.requestCount })
      .execute();

    return result[0]?.requestCount ?? 1;
  } catch (e) {
    console.error("incrementAndGetApiRateWindowCount error:", e);
    return 1;
  }
}
