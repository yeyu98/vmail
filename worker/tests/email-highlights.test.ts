import { beforeAll, describe, expect, inject, it } from "vitest";
import {
  applyD1Migrations,
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import worker, { type Env } from "../src/index";

const bindings = env as Env;
beforeAll(() => applyD1Migrations(bindings.DB, inject("migrations")));

type Summary = {
  id: string;
  codes: string[] | null;
  links: { url: string; label: string }[] | null;
};
const DAY = 86400;

async function user() {
  const id = crypto.randomUUID(),
    token = crypto.randomUUID(),
    now = Date.now();
  await bindings.DB.prepare(
    "INSERT INTO auth_user (id,name,email,email_verified,role,created_at,updated_at) VALUES (?,? ,?,1,'user',?,?)",
  )
    .bind(id, "Highlight test", id + "@example.com", now, now)
    .run();
  await bindings.DB.prepare(
    "INSERT INTO auth_session (id,token,expires_at,created_at,updated_at,user_id) VALUES (?,?,?,?,?,?)",
  )
    .bind(crypto.randomUUID(), token, now + 86400_000, now, now, id)
    .run();
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(bindings.BETTER_AUTH_SECRET!),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = btoa(
    String.fromCharCode(
      ...new Uint8Array(
        await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)),
      ),
    ),
  );
  return {
    id,
    headers: {
      Cookie:
        "better-auth.session_token=" +
        encodeURIComponent(token + "." + signature),
      Origin: "http://localhost:8787",
      "Content-Type": "application/json",
    },
  };
}

async function request(
  path: string,
  init: RequestInit = {},
  overrides: Partial<Env> = {},
) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request("http://localhost:8787" + path, init),
    {
      ...bindings,
      ...overrides,
    },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function runScheduled(overrides: Partial<Env> = {}) {
  const ctx = createExecutionContext();
  await worker.scheduled(
    { scheduledTime: Date.now(), cron: "0 * * * *", noRetry() {} },
    {
      ...bindings,
      ...overrides,
    },
    ctx,
  );
  await waitOnExecutionContext(ctx);
}

const encode = (subject: string) =>
  "=?UTF-8?B?" +
  btoa(String.fromCharCode(...new TextEncoder().encode(subject))) +
  "?=";
function message(to: string, subject: string, body: string, html = false) {
  return `From: "Sender" <sender@example.com>\r\nTo: ${to}\r\nSubject: ${encode(subject)}\r\nMessage-ID: <${crypto.randomUUID()}@example.com>\r\nMIME-Version: 1.0\r\nContent-Type: text/${html ? "html" : "plain"}; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${body}\r\n`;
}

async function deliver(to: string, raw: string) {
  let rejected = "";
  const ctx = createExecutionContext();
  await worker.email(
    {
      from: "sender@example.com",
      to,
      headers: new Headers(),
      raw: new Response(raw).body!,
      rawSize: new TextEncoder().encode(raw).length,
      setReject: (reason: string) => {
        rejected = reason;
      },
      forward: async () => {},
      reply: async () => {},
    },
    bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return rejected;
}

async function createMailbox(headers: Record<string, string> = {}) {
  const response = await request("/api/verify", {
    method: "POST",
    body: '{"domain":"example.test"}',
    headers,
  });
  expect(response.status).toBe(200);
  return response.json<{ mailbox: string; mailboxToken: string }>();
}

const inbox = (
  mailbox: { mailbox: string; mailboxToken: string },
  session?: Record<string, string>,
) => {
  const init = {
    method: "POST",
    headers: {
      Authorization: "Bearer " + mailbox.mailboxToken,
      "Content-Type": "application/json",
      ...session,
    },
    body: JSON.stringify({ address: mailbox.mailbox }),
  };
  return {
    init,
    list: async () => {
      const response = await request("/api/emails", init);
      return {
        status: response.status,
        rows: await response.json<Summary[]>(),
      };
    },
  };
};

async function expire(address: string) {
  await bindings.DB.prepare(
    "UPDATE mailboxes SET expires_at=unixepoch()-1 WHERE address=?",
  )
    .bind(address)
    .run();
  await runInDurableObject(
    bindings.ACCESS.getByName("mailbox:" + address),
    (_, state) => {
      state.storage.kv.put("mailboxExpiry", Date.now() - 1000);
    },
  );
}

/** 直接写入一封没有提取结果的邮件，模拟提取功能上线前入库的旧数据。 */
async function insertEmail(
  address: string,
  text = "Your verification code is 135790.",
  ageSeconds = 0,
) {
  const id = crypto.randomUUID(),
    stamp = Math.floor(Date.now() / 1000) - ageSeconds;
  await bindings.DB.prepare(
    'INSERT INTO emails (id,message_from,message_to,headers,"from",message_id,subject,text,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  )
    .bind(
      id,
      "sender@example.com",
      address,
      "[]",
      JSON.stringify({ address: "sender@example.com", name: "Sender" }),
      "<" + id + "@example.com>",
      "Legacy",
      text,
      stamp,
      stamp,
    )
    .run();
  return id;
}

/** 邮箱行 + 一封邮件；user_id 非空表示登录账户的邮箱。 */
async function seedMail(
  address: string,
  ageSeconds = 0,
  text = "x",
  userId: string | null = "legacy-key",
) {
  await bindings.DB.prepare(
    "INSERT OR IGNORE INTO mailboxes (id,address,domain,api_key_id,user_id,expires_at,created_at,updated_at) VALUES (?,?,?,'legacy',?,?,?,?)",
  )
    .bind(
      crypto.randomUUID(),
      address,
      "example.test",
      userId,
      Math.floor(Date.now() / 1000) - ageSeconds,
      Math.floor(Date.now() / 1000),
      Math.floor(Date.now() / 1000),
    )
    .run();
  return insertEmail(address, text, ageSeconds);
}

const body = (id: string) =>
  bindings.DB.prepare("SELECT html, text, codes FROM emails WHERE id=?")
    .bind(id)
    .first<{ html: string | null; text: string | null; codes: string }>();

describe("mail highlights, retention and storage budget", () => {
  it("extracts codes and links when mail arrives and returns them with the inbox list", async () => {
    const created = await createMailbox();
    expect(
      await deliver(
        created.mailbox,
        message(
          created.mailbox,
          "请验证你的设备",
          '<h1>Verify your device</h1><p>Enter this verification code:</p><div>4<b>8</b>2913</div><a href="https://github.com/session/verify?token=abc123def456ghi789">Verify your email</a>',
          true,
        ),
      ),
    ).toBe("");
    const { init, list } = inbox(created);
    const rows = (await list()).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].codes).toEqual(["482913"]);
    expect(rows[0].links).toEqual([
      {
        url: "https://github.com/session/verify?token=abc123def456ghi789",
        label: "Verify your email",
      },
    ]);
    const detail = await (
      await request("/api/emails/" + rows[0].id, { headers: init.headers })
    ).json<Summary>();
    expect(detail.codes).toEqual(["482913"]);
    expect(detail.links?.[0].label).toBe("Verify your email");
    // 入库时算过就不再重算
    await bindings.DB.prepare(
      "UPDATE emails SET codes='[]', links='[]' WHERE id=?",
    )
      .bind(rows[0].id)
      .run();
    expect((await list()).rows[0].codes).toEqual([]);
  });

  it("fills in mail that arrived before extraction existed, and only once", async () => {
    const created = await createMailbox();
    const legacy = await insertEmail(created.mailbox);
    expect(await body(legacy)).toMatchObject({ codes: null });
    const { list } = inbox(created);
    const first = await list();
    expect(first.rows[0].codes).toEqual(["135790"]);
    // 结果已写回；之后清空也不会再被重算
    expect(await body(legacy)).toMatchObject({ codes: '["135790"]' });
    await bindings.DB.prepare(
      "UPDATE emails SET codes='[]', links='[]' WHERE id=?",
    )
      .bind(legacy)
      .run();
    expect((await list()).rows[0].codes).toEqual([]);
  });

  it("keeps mail when the owner restores a mailbox and wipes it when an address changes hands", async () => {
    const owner = await user();
    const owned = await createMailbox(owner.headers);
    expect(
      await deliver(
        owned.mailbox,
        message(
          owned.mailbox,
          "注册验证",
          "您的验证码：906677，5 分钟内有效。",
        ),
      ),
    ).toBe("");
    await expire(owned.mailbox);
    const restored = await request("/api/account/mailbox-history/restore", {
      method: "POST",
      headers: owner.headers,
      body: JSON.stringify({ address: owned.mailbox }),
    });
    expect(restored.status, await restored.clone().text()).toBe(200);
    const token = (await restored.json<{ mailboxToken: string }>())
      .mailboxToken;
    // 恢复后的邮箱只认账户会话：不带 Cookie 的旧凭证不能读
    expect(
      (await inbox({ mailbox: owned.mailbox, mailboxToken: token }).list())
        .status,
    ).toBe(401);
    const { status, rows } = await inbox(
      { mailbox: owned.mailbox, mailboxToken: token },
      { Cookie: owner.headers.Cookie },
    ).list();
    expect(status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0].codes).toEqual(["906677"]);
    // 控制台的邮件列表同样带上
    const boxId = (await bindings.DB.prepare(
      "SELECT id FROM mailboxes WHERE address=?",
    )
      .bind(owned.mailbox)
      .first<{ id: string }>())!.id;
    const dashboard = await request(
      "/api/account/mailboxes/" + boxId + "/messages",
      { headers: owner.headers },
    );
    expect(dashboard.status).toBe(200);
    expect(
      await dashboard
        .json<{ data: Summary[] }>()
        .then((page) => page.data.map((row) => row.codes)),
    ).toEqual([["906677"]]);
    // 恢复后的邮箱能继续收信
    expect(
      await deliver(
        owned.mailbox,
        message(owned.mailbox, "注册验证", "您的验证码：424242。"),
      ),
    ).toBe("");
    expect(
      (
        await inbox(
          { mailbox: owned.mailbox, mailboxToken: token },
          { Cookie: owner.headers.Cookie },
        ).list()
      ).rows.map((row) => row.codes),
    ).toEqual([["424242"], ["906677"]]);

    // 匿名邮箱过期后被别的账户认领：原使用者的邮件不能跟着地址走
    const anonymous = await createMailbox();
    expect(
      await deliver(
        anonymous.mailbox,
        message(anonymous.mailbox, "注册验证", "您的验证码：123456。"),
      ),
    ).toBe("");
    await expire(anonymous.mailbox);
    const claim = await request("/api/account/mailbox-history/restore", {
      method: "POST",
      headers: owner.headers,
      body: JSON.stringify({ address: anonymous.mailbox }),
    });
    expect(claim.status).toBe(200);
    expect(
      await bindings.DB.prepare(
        "SELECT COUNT(*) AS n FROM emails WHERE message_to=?",
      )
        .bind(anonymous.mailbox)
        .first(),
    ).toEqual({ n: 0 });
  });

  it("purges unowned mail after a day, account mail after two weeks", async () => {
    const ownerId = (await user()).id;
    const owned = crypto.randomUUID() + "@example.test",
      anonymous = crypto.randomUUID() + "@example.test";
    const fresh = await seedMail(owned, 2 * DAY, "x", ownerId);
    const stale = await seedMail(owned, 15 * DAY, "x", ownerId);
    const orphan = await seedMail(anonymous, 2 * DAY, "x", null);
    await runScheduled();
    expect(await body(fresh)).not.toBeNull();
    expect(await body(stale)).toBeNull();
    expect(await body(orphan)).toBeNull();
  });

  it("drops the oldest bodies once they exceed the storage budget", async () => {
    const address = crypto.randomUUID() + "@example.test";
    const big = "x".repeat(600 * 1024);
    const oldest = await seedMail(address, 3 * DAY, big, "legacy-key");
    const middle = await seedMail(address, 2 * DAY, big, "legacy-key");
    const newest = await seedMail(address, DAY, big, "legacy-key");
    await bindings.DB.prepare(
      "UPDATE emails SET codes='[\"482913\"]' WHERE id=?",
    )
      .bind(oldest)
      .run();
    await runScheduled({ MAX_EMAIL_STORAGE_MB: "1" });
    // 预算 1 MB，三封共 1.8 MB：最旧的两封被剥离正文，最新的一封保留
    expect(await body(oldest)).toMatchObject({
      html: null,
      text: null,
      codes: '["482913"]',
    });
    expect(await body(middle)).toMatchObject({ text: null });
    expect(await body(newest)).toMatchObject({ text: big });
  });
});
