import assert from "node:assert/strict";
import test from "node:test";
import { extractHighlights } from "./email-highlights.ts";

type Source = Parameters<typeof extractHighlights>[0];
const codes = (source: Source) => extractHighlights(source).codes;
const links = (source: Source) => extractHighlights(source).links;

test("finds a verification code split across table cells and the button link", () => {
  const html = `<html><head><style>.code{font-size:32px;color:#333}</style></head><body>
<table width="100%"><tr><td align="center"><a href="https://github.com"><img src="https://ci.github.com/assets/logo.png" alt="GitHub"></a></td></tr>
<tr><td><h1>Verify your device</h1>
<p>We received a request to sign in to GitHub with your username. Enter this verification code to continue:</p>
<table><tr><td class="code">4</td><td class="code">8</td><td class="code">2</td><td class="code">9</td><td class="code">1</td><td class="code">3</td></tr></table>
<p>This code expires in 10&nbsp;minutes.</p>
<a href="https://github.com/session/verify-device?token=abc123def456ghi789" class="btn btn-primary">Verify your email</a>
<p>If you didn&#39;t request this, <a href="https://github.com/settings/sessions">review your sessions</a> or <a href="https://github.com/email_preferences">unsubscribe</a>.</p>
<p>&copy; 2026 GitHub, Inc. 88 Colin P Kelly Jr Street, San Francisco, CA 94107</p>
</td></tr></table></body></html>`;
  const result = extractHighlights({
    subject: "[GitHub] Please verify your device",
    html,
  });
  assert.deepEqual(result.codes, ["482913"]);
  assert.deepEqual(result.links, [
    {
      url: "https://github.com/session/verify-device?token=abc123def456ghi789",
      label: "Verify your email",
    },
  ]);
});

test("reads codes from the subject and from digits broken up by markup", () => {
  assert.deepEqual(
    codes({
      subject: "【知乎】注册验证 906677，5 分钟内有效",
      html: `<div style="font-size:32px;letter-spacing:6px">9<b>0</b>6677</div><p>验证码 5 分钟内有效，请勿泄露给他人。</p>`,
    }),
    ["906677"],
  );
  assert.deepEqual(codes({ subject: "482913", text: "482913" }), ["482913"]);
  assert.deepEqual(
    codes({
      subject: "Your Apple Account Code",
      text: "Your Apple Account code is: 482913\nThis code expires in 10 minutes.",
    }),
    ["482913"],
  );
  assert.deepEqual(
    codes({
      text: "Hi Alex,\n\n482913 is your Google verification code.\n\nDon't share it with anyone.",
    }),
    ["482913"],
  );
});

test("joins grouped digits so the copied code can be pasted directly", () => {
  for (const raw of ["482-913", "482 913", "4829 13", "48 29 13"]) {
    assert.deepEqual(
      codes({ text: `Your verification code: ${raw}` }),
      ["482913"],
      raw,
    );
  }
});

test("keeps every labeled code and caps the list at four", () => {
  assert.deepEqual(
    codes({
      text: "Email verification code: 111222. SMS verification code: 333-444.",
    }),
    ["111222", "333444"],
  );
  assert.deepEqual(codes({ text: "Backup codes: 11111 22222 33333" }), [
    "11111",
    "22222",
    "33333",
  ]);
  assert.deepEqual(
    codes({ text: "Codes: 111111 222222 333333 444444 555555" }),
    ["111111", "222222", "333333", "444444"],
  );
});

test("shows a bare code only when it stands alone and repeats", () => {
  assert.deepEqual(
    codes({ html: "<div>482913</div><p>Copy and paste it: <b>482913</b></p>" }),
    ["482913"],
  );
  assert.deepEqual(
    codes({ html: "<div>482913</div><p>Use it to sign in.</p>" }),
    [],
  );
});

test("ignores order numbers, coupon codes, addresses and contact numbers", () => {
  const noise = [
    "Your order number is 482913. Total: $42.00.",
    "Use promo code 12345 for 20% off",
    "Use code SAVE20 at checkout",
    "Your zip code is 12345",
    "Account number: 12345678. Routing number: 021000021.",
    "Call us at 555-0123 or +1 (800) 123-4567",
    "Meeting ID: 123 456 7890",
    "© 2026 Acme Inc. 88 Colin P Kelly Jr Street, San Francisco, CA 94107",
    "Last sign-in: 2026-12-15 14:03:22 from 192.168.1.1",
    "Authentication from 203.0.113.45 on 15-12-2026",
    "订单号 482913，付款金额 299 元",
    "SHA256 and UTF8 are supported",
  ];
  for (const text of noise) assert.deepEqual(codes({ text }), [], text);
  // 真验证码旁边的这些数字仍然不会混进来
  assert.deepEqual(
    codes({
      text: "Your verification code is 482913.\n\nOrder number: 789012\nSupport: 555-0123",
    }),
    ["482913"],
  );
});

test("accepts alphanumeric codes only with an explicit verification label", () => {
  assert.deepEqual(codes({ text: "Your login code is XK4T9M" }), ["XK4T9M"]);
  assert.deepEqual(codes({ text: "Verification code: A1B2C3" }), ["A1B2C3"]);
  assert.deepEqual(codes({ text: "Your code is XK4T9M" }), []);
});

test("picks up pickup, invitation and one-time passwords in Chinese mail", () => {
  assert.deepEqual(
    codes({ text: "您好，您的取件码为 8899，请及时前往丰巢柜取件。" }),
    ["8899"],
  );
  assert.deepEqual(
    codes({ subject: "邀请码", text: "您的邀请码：7F3K9Q，10 分钟内有效。" }),
    ["7F3K9Q"],
  );
  assert.deepEqual(codes({ text: "初始密码为 234567，请登录后尽快修改。" }), [
    "234567",
  ]);
  // “号码”“编号”里的“码”不是验证码
  assert.deepEqual(
    codes({ text: "订单编码 482913，手机号码 13800138000" }),
    [],
  );
});

test("does not count digits that belong to a link", () => {
  assert.deepEqual(
    codes({
      text: "Open https://example.com/verify?code=482913 to continue. Your verification code is 482913.",
    }),
    ["482913"],
  );
});

test("ranks action links and drops unsubscribe, legal, social and asset links", () => {
  const html = `<p>Welcome!</p>
<a class="btn btn-primary" href="https://app.example.com/users/confirm?confirmation_token=AbC123dEf456GhI789">Confirm my account</a>
<a href="https://app.example.com/verify-email">Verify your email address instead</a>
<a href="https://app.example.com/resend">Resend email</a>
<a href="https://app.example.com/unsubscribe?u=1&amp;id=2">Unsubscribe</a>
<a href="https://www.facebook.com/example"><img src="https://cdn.example.com/fb.png" alt="Facebook"></a>
<a href="https://www.instagram.com/example/">Instagram</a>
<a href="https://app.example.com/privacy">Privacy policy</a>
<a href="https://app.example.com/blog/how-to-reset-your-password">How to reset your password</a>
<a href="https://cdn.example.com/poster.jpg">Poster</a>
<a href="mailto:support@example.com">Support</a>`;
  assert.deepEqual(links({ html }), [
    {
      url: "https://app.example.com/users/confirm?confirmation_token=AbC123dEf456GhI789",
      label: "Confirm my account",
    },
    {
      url: "https://app.example.com/verify-email",
      label: "Verify your email address instead",
    },
  ]);
});

test("decodes entities in links and unwraps tracking redirects", () => {
  const html = `<a href="https://app.example.com/confirm?a=1&amp;token=abcdefgh12345678">Confirm</a>
<a href="https://click.mail.example/track/click?u=123&amp;url=https%3A%2F%2Fapp.example.com%2Fverify%3Ftoken%3Dzzzzzzzz12345678">Confirm your account</a>`;
  assert.deepEqual(links({ html }), [
    {
      url: "https://app.example.com/confirm?a=1&token=abcdefgh12345678",
      label: "Confirm",
    },
    {
      url: "https://app.example.com/verify?token=zzzzzzzz12345678",
      label: "Confirm your account",
    },
  ]);
});

test("reads links from plain-text mail and labels generic buttons with the host", () => {
  assert.deepEqual(
    links({
      text: "Please confirm your email address by clicking the link below:\nhttps://app.example.com/confirm?token=5f8a9b3c2d1e4f6a7b8c\n\nIf you didn't create an account, ignore this email.",
    }),
    [
      {
        url: "https://app.example.com/confirm?token=5f8a9b3c2d1e4f6a7b8c",
        label: "app.example.com",
      },
    ],
  );
  assert.deepEqual(
    links({
      html: '<a class="button" href="https://accounts.example.net/activate?id=abc123def456ghi789">Click here</a>',
    }),
    [
      {
        url: "https://accounts.example.net/activate?id=abc123def456ghi789",
        label: "accounts.example.net",
      },
    ],
  );
});

test("falls back to the only link in a message, but never to a random one of many", () => {
  assert.deepEqual(
    links({ text: "Hey, check this out: https://example.com/x" }),
    [{ url: "https://example.com/x", label: "Hey, check this out" }],
  );
  assert.deepEqual(
    links({
      text: "A: https://a.example.com/one B: https://b.example.com/two",
    }),
    [],
  );
});

test("caps links at four, most relevant first", () => {
  const html = [1, 2, 3, 4, 5, 6]
    .map((n) => `<a href="https://app.example.com/verify/${n}">Verify ${n}</a>`)
    .join("");
  assert.deepEqual(
    links({ html }).map((link) => link.url),
    [1, 2, 3, 4].map((n) => `https://app.example.com/verify/${n}`),
  );
});

test("returns nothing for mail without a code or a key link", () => {
  assert.deepEqual(
    extractHighlights({
      subject: "Welcome to our newsletter",
      html: "<p>Sale! 50% off.</p>",
    }),
    {
      codes: [],
      links: [],
    },
  );
  assert.deepEqual(extractHighlights({}), { codes: [], links: [] });
});
