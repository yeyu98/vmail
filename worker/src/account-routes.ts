import { deploymentSettings } from "./deployment-settings";
import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { authReady, createAuth } from "./auth";
import { apikey } from "./auth-schema";
import type { Env } from "./index";
import { failure, reserveGlobal } from "./guard";
import { hashToken } from "./key-token";
import {
  getMailboxMessages,
  findMailboxMessage,
  deleteMailboxMessage,
} from "./database/dao";
import { MAX_API_KEYS, positive, DEFAULT_MAX_ACTIVE_MAILBOXES } from "./limits";
import { createMailboxToken, isAllowedMailboxAddress } from "./sender";
import { z } from "zod";
import { recoverMailbox } from "./mailbox-recovery";
import { adminOverview } from "./admin-overview";
import { paginationQuery, pageInfo } from "./pagination";
function effectiveUser<
  T extends { email: string; role: string; email_verified?: number },
>(row: T, env: Env): T {
  if (
    row.email_verified &&
    (env.ADMIN_EMAILS ?? "")
      .split(",")
      .some((email) => email.trim().toLowerCase() === row.email.toLowerCase())
  )
    return { ...row, role: "admin" };
  return row;
}
const routes = new Hono<{
  Bindings: Env;
  Variables: {
    ownedAddress: string;
    account: { id: string; name: string; email: string; role: string };
  };
}>();
routes.use("*", async (c, next) => {
  if (!authReady(c.env))
    return failure("AUTH_UNAVAILABLE", "Sign-in is not configured yet", 503);
  const budget = await reserveGlobal(
    c.env,
    c.req.header("CF-Connecting-IP") ?? "account",
  );
  if (budget) return budget;
  if (
    !["GET", "HEAD"].includes(c.req.method) &&
    c.req.header("Origin") !== new URL(c.env.BETTER_AUTH_URL!).origin
  )
    return failure("FORBIDDEN", "Invalid request origin", 403);
  const session = await createAuth(c.env).api.getSession({
    headers: c.req.raw.headers,
  });
  if (!session) return failure("UNAUTHORIZED", "Sign in to continue", 401);
  if (
    (await c.env.ACCESS.getByName("user:" + session.user.id).accessState())
      .banned
  )
    return failure("ACCOUNT_BANNED", "Account is banned", 403);
  const row = await c.env.DB.prepare(
    "SELECT id, name, email, role FROM auth_user WHERE id = ?",
  )
    .bind(session.user.id)
    .first<{ id: string; name: string; email: string; role: string }>();
  if (!row) return failure("UNAUTHORIZED", "Account not found", 401);
  const admins = (c.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  // Allow-listed administrators still need to authenticate with a trusted OAuth provider.
  if (session.user.emailVerified && admins.includes(row.email.toLowerCase()))
    row.role = "admin";
  c.set("account", row);
  c.header("Cache-Control", "no-store");
  await next();
});
routes.get("/me", (c) =>
  c.json({ user: c.get("account"), maxKeys: MAX_API_KEYS }),
);

routes.get("/sending", async (c) => {
  const quota = await c.env.ACCESS.getByName(
    "user:" + c.get("account").id,
  ).quota({
    key: "send-day",
    max: positive(c.env.SEND_USER_DAILY_LIMIT, 10),
    seconds: 86400,
  });
  return c.json(quota);
});
routes.get("/overview", async (c) => {
  const id = c.get("account").id;
  const day = new Date().toISOString().slice(0, 10);
  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      "SELECT date, SUM(api_calls) AS api_calls, SUM(mailboxes_created) AS mailboxes_created, SUM(emails_received) AS emails_received FROM usage_daily WHERE owner_id=? AND date>=? GROUP BY date ORDER BY date DESC LIMIT 7",
    ).bind(id, new Date(Date.now() - 6 * 86400_000).toISOString().slice(0, 10)),
    c.env.DB.prepare(
      "SELECT provider_id FROM auth_account WHERE user_id=? LIMIT 5",
    ).bind(id),
    c.env.DB.prepare("SELECT created_at FROM auth_user WHERE id=?").bind(id),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS attempts, SUM(status='sent') AS sent FROM outbound_logs WHERE user_id=? AND created_at>=?",
    ).bind(id, Date.parse(day + "T00:00:00Z")),
  ]);
  return c.json({
    days: results[0].results,
    today: day,
    sending: results[3].results[0],
    providers: results[1].results,
    createdAt: (results[2].results[0] as { created_at?: number } | undefined)
      ?.created_at,
  });
});
routes.get("/mailboxes", async (c) => {
  const cursor = c.req.query("cursor") ?? "";
  if (cursor.length > 128)
    return failure("VALIDATION_ERROR", "Invalid cursor", 400);
  const result = await c.env.DB.prepare(
    "SELECT id,address,created_at,expires_at FROM mailboxes WHERE user_id=? AND id>? ORDER BY id LIMIT 51",
  )
    .bind(c.get("account").id, cursor)
    .all<{ id: string }>();
  return c.json({
    mailboxes: result.results.slice(0, 50),
    nextCursor: result.results.length > 50 ? result.results[49].id : null,
  });
});

// 邮箱历史：最近 30 天创建记录，滚动窗口（更早的由定时任务物理删除；列按秒存储）
// 支持 ?q= 地址模糊搜索与 ?cursor=created_at:id 游标分页
routes.get("/mailbox-history", async (c) => {
  const q = (c.req.query("q") ?? "").trim().toLowerCase();
  const cursor = c.req.query("cursor") ?? "";
  if (q.length > 64 || cursor.length > 128)
    return failure("VALIDATION_ERROR", "Invalid query", 400);
  const params: unknown[] = [
    c.get("account").id,
    Math.floor((Date.now() - 30 * 86400_000) / 1000),
  ];
  let where = "user_id=? AND created_at>=?";
  if (q) {
    where += " AND address LIKE ? ESCAPE '\\'";
    params.push("%" + q.replace(/[\\%_]/g, (m) => "\\" + m) + "%");
  }
  if (cursor) {
    const sep = cursor.lastIndexOf(":");
    const cursorSec = Number(cursor.slice(0, sep));
    const cursorId = cursor.slice(sep + 1);
    if (sep < 1 || !Number.isFinite(cursorSec) || !cursorId)
      return failure("VALIDATION_ERROR", "Invalid cursor", 400);
    where += " AND (created_at < ? OR (created_at = ? AND id < ?))";
    params.push(cursorSec, cursorSec, cursorId);
  }
  const result = await c.env.DB.prepare(
    `SELECT id, address, created_at, expires_at FROM mailboxes WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT 21`,
  )
    .bind(...params)
    .all<{
      id: string;
      address: string;
      created_at: number;
      expires_at: number | null;
    }>();
  // 历史数据存在秒/毫秒两种时间存储，统一归一化为毫秒
  const ms = (v: number | null) => (v ? (v < 1e12 ? v * 1000 : v) : null);
  const page = result.results.slice(0, 20);
  return c.json({
    history: page.map((row) => ({
      address: row.address,
      createdAt: ms(row.created_at) ?? 0,
      expiresAt: ms(row.expires_at),
    })),
    nextCursor:
      result.results.length > 20
        ? `${page[19].created_at}:${page[19].id}`
        : null,
  });
});

// 恢复历史邮箱：仍有效且属于本人则补签访问凭证；已过期则重建同地址并归属当前账户
routes.post("/mailbox-history/restore", async (c) => {
  const parsed = z
    .object({ address: z.string().min(3).max(254) })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    return failure("VALIDATION_ERROR", "Invalid address", 400);
  const userId = c.get("account").id;
  const address = parsed.data.address.trim().toLowerCase();
  if (
    !/^[a-z0-9][a-z0-9._-]{0,63}@[^@\s]+$/.test(address) ||
    !isAllowedMailboxAddress(address, c.env.EMAIL_DOMAIN)
  )
    return failure("INVALID_ADDRESS", "Invalid mailbox address", 400);
  if (!c.env.MAILBOX_TOKEN_SECRET)
    return failure(
      "SERVICE_UNAVAILABLE",
      "Mailbox authorization is not configured",
      503,
    );
  const ledger = c.env.ACCESS.getByName("mailbox:" + address);
  const state = await ledger.mailboxState();
  if (state.expiresAt > Date.now() && state.owner === userId) {
    return c.json({
      address,
      mailboxToken: await createMailboxToken(
        address,
        c.env.MAILBOX_TOKEN_SECRET,
        Date.now(),
        24 * 60 * 60,
      ),
      expiresAt: state.expiresAt,
    });
  }
  if (state.owner && state.owner !== userId)
    return failure(
      "OWNERSHIP_CONFLICT",
      "Mailbox belongs to another account",
      409,
    );
  const box = await c.env.DB.prepare(
    "SELECT user_id FROM mailboxes WHERE address=?",
  )
    .bind(address)
    .first<{ user_id: string | null }>();
  if (box?.user_id && box.user_id !== userId)
    return failure(
      "OWNERSHIP_CONFLICT",
      "Mailbox belongs to another account",
      409,
    );
  const now = Date.now();
  const expiresAt = now + 24 * 60 * 60 * 1000;
  if (
    !(await c.env.ACCESS.getByName("user:" + userId).reserveMailbox(
      address,
      expiresAt,
      positive(c.env.MAX_ACTIVE_MAILBOXES, DEFAULT_MAX_ACTIVE_MAILBOXES),
    ))
  )
    return failure("MAILBOX_LIMIT", "Mailbox creation limit reached", 429);
  // 重建：清掉可能残留的旧邮件；条件更新防止并发下冒领
  await c.env.DB.prepare("DELETE FROM emails WHERE message_to=?")
    .bind(address)
    .run();
  const saved = await c.env.DB.prepare(
    "INSERT INTO mailboxes (id,address,domain,api_key_id,user_id,expires_at,created_at,updated_at) VALUES (?,?,?,'recovery',?,?,?,?) " +
      "ON CONFLICT(address) DO UPDATE SET user_id=excluded.user_id, expires_at=excluded.expires_at, updated_at=excluded.updated_at " +
      "WHERE mailboxes.user_id IS NULL OR mailboxes.user_id='' OR mailboxes.user_id=excluded.user_id RETURNING id",
  )
    .bind(
      crypto.randomUUID(),
      address,
      address.split("@")[1],
      userId,
      Math.floor(expiresAt / 1000),
      Math.floor(now / 1000),
      Math.floor(now / 1000),
    )
    .first<{ id: string }>();
  if (!saved)
    return failure(
      "OWNERSHIP_CONFLICT",
      "Mailbox belongs to another account",
      409,
    );
  await ledger.activateMailbox(expiresAt, false, userId);
  return c.json({
    address,
    mailboxToken: await createMailboxToken(
      address,
      c.env.MAILBOX_TOKEN_SECRET,
      Date.now(),
      24 * 60 * 60,
    ),
    expiresAt,
  });
});
// Recovery authenticates by account ownership, not by the expired mailbox token.
routes.post("/mailboxes/:id/reactivate", async (c) => {
  const userId = c.get("account").id;
  const box = await c.env.DB.prepare(
    "SELECT address FROM mailboxes WHERE id=? AND user_id=?",
  )
    .bind(c.req.param("id"), userId)
    .first<{ address: string }>();
  if (!box) return failure("NOT_FOUND", "Mailbox not found", 404);
  const quota = await c.env.ACCESS.getByName("user:" + userId).consume([
    { key: "reactivate-minute", max: 10, seconds: 60 },
    { key: "reactivate-day", max: 300, seconds: 86400 },
  ]);
  if (!quota.allowed)
    return failure(
      "RATE_LIMITED",
      "Reactivation limit reached",
      429,
      quota.retryAfter,
    );
  const result = await recoverMailbox(c.env, {
    userId,
    actorId: userId,
    address: box.address,
    reason: "Account owner reactivation",
    allowClaim: false,
  });
  if (result.code === "RECOVERED") return c.json(result);
  const messages: Record<string, string> = {
    MAILBOX_LIMIT:
      "Active mailbox limit reached. Wait for another mailbox to expire.",
    OWNERSHIP_CONFLICT: "Mailbox ownership requires administrator review.",
    INVALID_ADDRESS: "This mailbox domain is no longer available.",
    RECOVERY_BUSY: "Mailbox recovery is in progress. Please retry shortly.",
    ACCOUNT_BANNED: "Account is banned",
    ACCOUNT_NOT_VERIFIED: "A verified account is required",
  };
  return failure(
    result.code,
    messages[result.code] ?? "Recovery is incomplete. Please retry.",
    result.code === "MAILBOX_LIMIT"
      ? 429
      : result.code === "RETRY_REQUIRED"
        ? 503
        : 409,
  );
});
routes.use("/mailboxes/:id/*", async (c, next) => {
  const box = await c.env.DB.prepare(
    "SELECT address FROM mailboxes WHERE id=? AND user_id=? AND expires_at>?",
  )
    .bind(c.req.param("id"), c.get("account").id, Math.floor(Date.now() / 1000))
    .first<{ address: string }>();
  if (!box) return failure("NOT_FOUND", "Mailbox not found or expired", 404);
  c.set("ownedAddress", box.address);
  await next();
});
routes.get("/mailboxes/:id/messages", async (c) => {
  try {
    return c.json(
      await getMailboxMessages(drizzle(c.env.DB), c.get("ownedAddress"), {
        limit: 20,
        cursor: c.req.query("cursor"),
      }),
    );
  } catch {
    return failure("VALIDATION_ERROR", "Invalid cursor", 400);
  }
});
routes.get("/mailboxes/:id/messages/:messageId", async (c) => {
  const message = await findMailboxMessage(
    drizzle(c.env.DB),
    c.get("ownedAddress"),
    c.req.param("messageId"),
  );
  return message
    ? c.json({ data: message })
    : failure("NOT_FOUND", "Message not found", 404);
});
routes.delete("/mailboxes/:id/messages/:messageId", async (c) => {
  const deleted = await deleteMailboxMessage(
    drizzle(c.env.DB),
    c.get("ownedAddress"),
    c.req.param("messageId"),
  );
  return c.json({ success: deleted });
});
routes.get("/keys", async (c) => {
  const keys = await drizzle(c.env.DB)
    .select({
      id: apikey.id,
      name: apikey.name,
      start: apikey.start,
      createdAt: apikey.createdAt,
      expiresAt: apikey.expiresAt,
      enabled: apikey.enabled,
    })
    .from(apikey)
    .where(eq(apikey.referenceId, c.get("account").id));
  return c.json({
    keys: keys.filter(
      (k) => k.enabled && (!k.expiresAt || k.expiresAt.getTime() > Date.now()),
    ),
    maxKeys: MAX_API_KEYS,
  });
});
routes.post("/keys", async (c) => {
  if (c.env.ENABLE_OPENAPI !== "true")
    return failure("OPENAPI_DISABLED", "API access is disabled", 403);
  const user = c.get("account");
  const ledger = c.env.ACCESS.getByName("user:" + user.id);
  const issuance = await ledger.accessState();
  if (issuance.keysPaused)
    return failure(
      "MODERATION_PENDING",
      "Key management is temporarily locked",
      409,
    );
  if (issuance.banned)
    return failure("ACCOUNT_BANNED", "Account is banned", 403);
  const limit = await ledger.consume([
    { key: "key-create", seconds: 86400, max: 10 },
  ]);
  if (!limit.allowed)
    return failure(
      "RATE_LIMITED",
      "Daily key creation limit reached",
      429,
      limit.retryAfter,
    );
  const body = await c.req.json<{ name?: string; token?: string }>();
  if (c.env.TURNSTILE_SECRET) {
    const result = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        body: new URLSearchParams({
          secret: c.env.TURNSTILE_SECRET,
          response: body.token ?? "",
          remoteip: c.req.header("CF-Connecting-IP") ?? "",
        }),
      },
    );
    if (!(await result.json<{ success: boolean }>()).success)
      return failure(
        "CAPTCHA_REQUIRED",
        "Please complete the verification",
        400,
      );
  }
  try {
    const key = await createAuth(c.env, user.id).api.createApiKey({
      body: {
        userId: user.id,
        name: (body.name ?? "API Key").trim().slice(0, 64) || "API Key",
        expiresIn: 90 * 86400,
      },
    });
    // If registration fails, remove the unusable key. Never expose it before registration.
    try {
      if (
        !(await ledger.registerKey(
          {
            id: key.id,
            digest: await hashToken(key.key),
            expiresAt: new Date(key.expiresAt!).getTime(),
          },
          issuance.epoch,
        ))
      )
        throw new Error("API_KEY_LIMIT");
    } catch (error) {
      await drizzle(c.env.DB).delete(apikey).where(eq(apikey.id, key.id));
      throw error;
    }
    return c.json({ key: key.key, id: key.id }, 201);
  } catch (error) {
    if (
      String(error).includes("API_KEY_LIMIT") ||
      String(error).includes("Failed to create API key")
    )
      return failure(
        "API_KEY_LIMIT",
        "You can have at most 3 active API keys",
        409,
      );
    throw error;
  }
});
routes.delete("/keys/:id", async (c) => {
  const user = c.get("account"),
    id = c.req.param("id");
  // Revocation reaches the authoritative request registry before the D1 record is removed.
  await c.env.ACCESS.getByName("user:" + user.id).revokeKey(id);
  await drizzle(c.env.DB)
    .delete(apikey)
    .where(and(eq(apikey.id, id), eq(apikey.referenceId, user.id)));
  return c.json({ success: true });
});
routes.use("/admin/*", async (c, next) => {
  if (c.get("account").role !== "admin")
    return failure("FORBIDDEN", "Administrator access required", 403);
  await next();
});
const recoveryRequest = z.object({
  addresses: z
    .array(z.string().trim().toLowerCase().min(3).max(254))
    .min(1)
    .max(100),
  reason: z.string().trim().min(10).max(500),
  ownershipConfirmed: z.literal(true),
  dryRun: z.boolean().default(true),
});
routes.post("/admin/users/:id/mailboxes/recover", async (c) => {
  const parsed = recoveryRequest.safeParse(
    await c.req.json().catch(() => null),
  );
  if (!parsed.success)
    return failure(
      "VALIDATION_ERROR",
      "Provide 1-100 addresses, an audit reason and explicit ownership confirmation",
      400,
    );
  const results = [];
  for (const address of new Set(parsed.data.addresses)) {
    results.push(
      await recoverMailbox(c.env, {
        userId: c.req.param("id"),
        actorId: c.get("account").id,
        address,
        reason: parsed.data.reason,
        allowClaim: true,
        dryRun: parsed.data.dryRun,
      }),
    );
  }
  return c.json({ dryRun: parsed.data.dryRun, results });
});
routes.get("/admin/users/:id/mailbox-recoveries", async (c) => {
  const logs = await c.env.DB.prepare(
    "SELECT id,actor_id,address,action,reason,expires_at,status,created_at FROM mailbox_recovery_logs WHERE user_id=? ORDER BY created_at DESC LIMIT 100",
  )
    .bind(c.req.param("id"))
    .all();
  return c.json({ logs: logs.results });
});
routes.get("/admin/sending", async (c) =>
  c.json(
    await c.env.ACCESS.getByName("global:outbound").quota({
      key: "send-day",
      max: positive(c.env.SEND_GLOBAL_DAILY_LIMIT, 100),
      seconds: 86400,
    }),
  ),
);
routes.get("/admin/settings", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json(deploymentSettings(c.env));
});
routes.get("/admin/overview", async (c) => c.json(await adminOverview(c.env)));
routes.patch("/admin/users/:id/role", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ role?: string }>();
  if (!["user", "admin"].includes(body.role ?? ""))
    return failure("VALIDATION_ERROR", "Role must be user or admin", 400);
  if (id === c.get("account").id)
    return failure(
      "FORBIDDEN",
      "You cannot change your own administrator role",
      403,
    );
  const target = await c.env.DB.prepare(
    "SELECT email FROM auth_user WHERE id = ?",
  )
    .bind(id)
    .first<{ email: string }>();
  if (!target) return failure("NOT_FOUND", "User not found", 404);
  if (
    (c.env.ADMIN_EMAILS ?? "")
      .split(",")
      .some(
        (email) => email.trim().toLowerCase() === target.email.toLowerCase(),
      )
  )
    return failure(
      "FORBIDDEN",
      "This administrator is managed by ADMIN_EMAILS",
      403,
    );
  await c.env.DB.prepare(
    "UPDATE auth_user SET role = ?, updated_at = ? WHERE id = ?",
  )
    .bind(body.role, Date.now(), id)
    .run();
  return c.json({ success: true });
});

routes.post("/admin/users/:id/disable-keys", async (c) => {
  const id = c.req.param("id");
  if (
    !(await c.env.DB.prepare("SELECT id FROM auth_user WHERE id = ?")
      .bind(id)
      .first())
  )
    return failure("NOT_FOUND", "User not found", 404);
  const ledger = c.env.ACCESS.getByName("user:" + id);
  const epoch = await ledger.beginModeration();
  if (epoch === null)
    return failure(
      "MODERATION_PENDING",
      "Another moderation action is in progress",
      409,
    );
  await c.env.DB.prepare(
    "UPDATE auth_apikey SET enabled=0, updated_at=? WHERE reference_id=?",
  )
    .bind(Date.now(), id)
    .run();
  await ledger.finishModeration(epoch);
  return c.json({ success: true });
});
routes.patch("/admin/users/:id/ban", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ banned?: boolean }>();
  if (typeof body.banned !== "boolean")
    return failure("VALIDATION_ERROR", "banned must be boolean", 400);
  const target = await c.env.DB.prepare(
    "SELECT email, role, email_verified FROM auth_user WHERE id=?",
  )
    .bind(id)
    .first<{ email: string; role: string; email_verified: number }>();
  if (!target) return failure("NOT_FOUND", "User not found", 404);
  if (
    id === c.get("account").id ||
    effectiveUser(target, c.env).role === "admin"
  )
    return failure(
      "FORBIDDEN",
      "Remove the administrator role before banning this account; you cannot ban yourself",
      403,
    );
  const ledger = c.env.ACCESS.getByName("user:" + id);
  // Fail closed: block at the authoritative ledger before updating D1.
  const epoch = await ledger.beginModeration(body.banned ? true : undefined);
  if (epoch === null)
    return failure(
      "MODERATION_PENDING",
      "Another moderation action is in progress",
      409,
    );
  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE auth_user SET banned=?, updated_at=? WHERE id=?",
    ).bind(Number(body.banned), Date.now(), id),
    c.env.DB.prepare(
      "UPDATE auth_apikey SET enabled=0, updated_at=? WHERE reference_id=?",
    ).bind(Date.now(), id),
    c.env.DB.prepare("DELETE FROM auth_session WHERE user_id=?").bind(id),
  ]);
  await ledger.finishModeration(epoch, !body.banned);
  return c.json({ success: true });
});

async function outboundHistory(env: Env, owner: string, cursor: string) {
  if (owner.length > 128 || cursor.length > 512)
    return failure("VALIDATION_ERROR", "Invalid filter", 400);
  let time = Date.now() + 1,
    id = "";
  if (cursor) {
    try {
      const decoded = JSON.parse(atob(cursor));
      if (
        !Number.isSafeInteger(decoded.time) ||
        typeof decoded.id !== "string" ||
        decoded.id.length > 64
      )
        throw new Error();
      time = decoded.time;
      id = decoded.id;
    } catch {
      return failure("VALIDATION_ERROR", "Invalid cursor", 400);
    }
  }
  const since = Date.now() - 30 * 86400_000;
  const condition = owner ? "user_id=? AND " : "";
  const prefix: (string | number)[] = owner ? [owner] : [];
  const [rows, stats] = await env.DB.batch([
    env.DB.prepare(
      "SELECT id,created_at,user_id,mailbox,recipient,channel,status,subject FROM outbound_logs WHERE " +
        condition +
        "created_at>=? AND (created_at,id)<(?,?) ORDER BY created_at DESC,id DESC LIMIT 51",
    ).bind(...prefix, since, time, id),
    env.DB.prepare(
      "SELECT status,COUNT(*) AS count FROM outbound_logs WHERE " +
        condition +
        "created_at>=? GROUP BY status",
    ).bind(...prefix, since),
  ]);
  const logs = rows.results.slice(0, 50),
    last = logs.at(-1) as { created_at: number; id: string } | undefined;
  return Response.json({
    logs,
    stats: stats.results,
    retentionDays: 30,
    nextCursor:
      rows.results.length > 50 && last
        ? btoa(JSON.stringify({ time: last.created_at, id: last.id }))
        : null,
  });
}
async function outboundDetail(env: Env, id: string, owner?: string) {
  if (id.length > 64)
    return failure("VALIDATION_ERROR", "Invalid message", 400);
  const row = await env.DB.prepare(
    "SELECT * FROM outbound_logs WHERE id=? AND created_at>=?" +
      (owner ? " AND user_id=?" : ""),
  )
    .bind(id, Date.now() - 30 * 86400_000, ...(owner ? [owner] : []))
    .first();
  return row
    ? Response.json({ message: row })
    : failure("NOT_FOUND", "Message not found", 404);
}
routes.get("/outbound/:id", (c) =>
  outboundDetail(c.env, c.req.param("id"), c.get("account").id),
);
routes.get("/admin/outbound/:id", (c) =>
  outboundDetail(c.env, c.req.param("id")),
);
routes.get("/outbound", (c) =>
  outboundHistory(c.env, c.get("account").id, c.req.query("cursor") ?? ""),
);
routes.get("/admin/outbound", async (c) => {
  const parsed = paginationQuery
    .extend({ userId: z.string().trim().max(128).default("") })
    .safeParse(c.req.query());
  if (!parsed.success)
    return failure(
      "VALIDATION_ERROR",
      "Invalid outgoing mail pagination or filter",
      400,
    );
  const { page, pageSize, sort, userId } = parsed.data;
  const now = Date.now();
  const condition =
    "created_at>=? AND created_at<=?" + (userId ? " AND user_id=?" : "");
  const args: (string | number)[] = [
    now - 30 * 86400_000,
    now,
    ...(userId ? [userId] : []),
  ];
  const stats = await c.env.DB.prepare(
    "SELECT status,COUNT(*) AS count FROM outbound_logs WHERE " +
      condition +
      " GROUP BY status",
  )
    .bind(...args)
    .all<{ status: string; count: number }>();
  const pagination = pageInfo(
    stats.results.reduce((total, row) => total + row.count, 0),
    page,
    pageSize,
  );
  const direction = sort === "oldest" ? "ASC" : "DESC";
  const logs = await c.env.DB.prepare(
    `SELECT id,created_at,user_id,mailbox,recipient,channel,status,subject FROM outbound_logs WHERE ${condition} ORDER BY created_at ${direction},id ${direction} LIMIT ? OFFSET ?`,
  )
    .bind(...args, pageSize, (pagination.page - 1) * pageSize)
    .all();
  return c.json({
    logs: logs.results,
    stats: stats.results,
    ...pagination,
    retentionDays: 30,
  });
});
routes.get("/admin/logs", async (c) => {
  const owner = c.req.query("userId") ?? "";
  if (owner.length > 128)
    return failure("VALIDATION_ERROR", "Invalid user", 400);
  let before = Date.now() + 1,
    id = "";
  const cursor = c.req.query("cursor");
  if (cursor) {
    try {
      if (cursor.length > 512) throw new Error();
      const decoded = JSON.parse(atob(cursor));
      if (
        !Number.isSafeInteger(decoded.time) ||
        typeof decoded.id !== "string" ||
        decoded.id.length > 64
      )
        throw new Error();
      before = decoded.time;
      id = decoded.id;
    } catch {
      return failure("VALIDATION_ERROR", "Invalid cursor", 400);
    }
  }
  const conditions = owner ? "user_id = ? AND " : "";
  const args: (string | number)[] = owner ? [owner] : [];
  args.push(Date.now() - 7 * 86400_000, before, id);
  const result = await c.env.DB.prepare(
    "SELECT * FROM api_request_logs WHERE " +
      conditions +
      "created_at >= ? AND (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT 51",
  )
    .bind(...args)
    .all<{ id: string; created_at: number; user_id: string }>();
  const logs = result.results.slice(0, 50);
  const ids = [...new Set(logs.map((row) => row.user_id))];
  const users = ids.length
    ? await c.env.DB.prepare(
        "SELECT id,name,email FROM auth_user WHERE id IN (" +
          ids.map(() => "?").join(",") +
          ")",
      )
        .bind(...ids)
        .all<{ id: string; name: string; email: string }>()
    : { results: [] };
  const last = logs.at(-1);
  return c.json({
    logs: logs.map((row) => ({
      ...row,
      user: users.results.find((user) => user.id === row.user_id) ?? null,
    })),
    nextCursor:
      result.results.length > 50 && last
        ? btoa(JSON.stringify({ time: last.created_at, id: last.id }))
        : null,
    retentionDays: 7,
    delaySeconds: 60,
  });
});

routes.get("/admin/users", async (c) => {
  const query = paginationQuery.safeParse(c.req.query());
  if (!query.success)
    return failure(
      "VALIDATION_ERROR",
      "Invalid user list pagination or sort",
      400,
    );
  const { pageSize } = query.data;
  const total =
    (await c.env.DB.prepare(
      "SELECT COUNT(*) AS total FROM auth_user",
    ).first<number>("total")) ?? 0;
  const pagination = pageInfo(total, query.data.page, pageSize);
  const direction = query.data.sort === "oldest" ? "ASC" : "DESC";
  const result = await c.env.DB.prepare(
    `SELECT id, name, email, image, role, banned, email_verified, created_at FROM auth_user ORDER BY created_at ${direction}, id ${direction} LIMIT ? OFFSET ?`,
  )
    .bind(pageSize, (pagination.page - 1) * pageSize)
    .all<{
      id: string;
      name: string;
      email: string;
      role: string;
      email_verified: number;
    }>();
  return c.json({
    users: result.results.map((row) => effectiveUser(row, c.env)),
    ...pagination,
  });
});
routes.get("/admin/users/:id", async (c) => {
  const id = c.req.param("id");
  const since = new Date(Date.now() - 30 * 86400_000)
    .toISOString()
    .slice(0, 10);
  const cursor = c.req.query("cursor") ?? "";
  const results = await c.env.DB.batch<Record<string, unknown>>([
    c.env.DB.prepare(
      "SELECT id, name, email, role, banned, email_verified, created_at FROM auth_user WHERE id = ?",
    ).bind(id),
    c.env.DB.prepare(
      "SELECT id, name, start, enabled, created_at, expires_at FROM auth_apikey WHERE reference_id = ? ORDER BY created_at DESC LIMIT 100",
    ).bind(id),
    c.env.DB.prepare(
      "SELECT * FROM usage_daily WHERE owner_id = ? AND date >= ? ORDER BY date DESC LIMIT 1000",
    ).bind(id, since),
    c.env.DB.prepare(
      "SELECT id, address, created_at, expires_at FROM mailboxes WHERE user_id = ? AND id > ? ORDER BY id LIMIT 51",
    ).bind(id, cursor),
  ]);
  const boxes = results[3].results.slice(0, 50);
  return c.json({
    user: results[0].results[0]
      ? effectiveUser(
          results[0].results[0] as {
            email: string;
            role: string;
            email_verified: number;
          },
          c.env,
        )
      : null,
    keys: results[1].results,
    usage: results[2].results,
    mailboxes: boxes,
    nextCursor: results[3].results.length > 50 ? boxes.at(-1)?.id : null,
    statisticsDelaySeconds: 300,
  });
});
export default routes;
