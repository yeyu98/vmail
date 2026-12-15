// 收信时从邮件里提取验证码与关键链接，收件箱不必打开正文就能直接复制。
// 宁可漏掉也不猜错：只有带验证字样、或独立成行且反复出现的数字才算验证码。

export type EmailLink = { url: string; label: string };
export type Highlights = { codes: string[]; links: EmailLink[] };
type Source = {
  subject?: string | null;
  text?: string | null;
  html?: string | null;
};
type Link = { url: string; text: string; label: string; button: boolean };
type Hit = { kind: "strong" | "weak" | "negative"; start: number; end: number };

const MAX_ITEMS = 4;
const MIN_CODE_SCORE = 4.5;
const MIN_LINK_SCORE = 2.5;
const LABEL_LIMIT = 40;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  middot: "·",
  bull: "•",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  times: "×",
  deg: "°",
  euro: "€",
  pound: "£",
  yen: "¥",
  hearts: "♥",
  check: "✓",
  rarr: "→",
  larr: "←",
};
// 控制字符、零宽字符与软连字符会拆开验证码，匹配前先去掉
const INVISIBLE = new RegExp(
  "[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f\\u00ad\\u200b-\\u200f\\u2060\\ufeff]",
  "g",
);
const BLANK = new RegExp("[\\s\\u00a0\\u3000]+", "g");
const BLOCK_TAG =
  /<\/?(?:address|article|aside|blockquote|br|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|tfoot|thead|tr|ul)\b[^>]*>/gi;

// 纯数字验证码：2–4 位一组、用空格/连字符分隔（482 913、4829-13），或不分组的 4–8 位
const DIGITS = /(?<![\w.#№])(?:\d{2,4}(?:[ -]\d{2,4}){1,3}|\d{4,8})(?![\w])/g;
// 大写字母与数字混合的一次性口令，必须有验证字样才采用
const ALNUM =
  /(?<![A-Za-z0-9])(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{5,8}(?![A-Za-z0-9])/g;
const PHONE_LIKE = /^\d{3}[ -]\d{4}$/;

// 明确的验证 / 一次性凭证；中文里“取件码”“邀请码”这类同样值得一键复制
const STRONG =
  /verif|otp|passcode|one[\s-]?time|2fa|two[\s-]?factor|security\s+code|login\s+code|sign[\s-]?in\s+code|confirm(?:ation|ing)?\s+code|activation\s+code|authenticat|验证|驗證|码|碼|密码|密碼|口令|認証|確認番号|ワンタイム|인증|رمز التحقق|doğrulama|подтвержд|проверк|weryfik|verifiz|best[äa]tig|v[ée]rification|verifica/gi;
// 泛指“码”的词：单独出现时证据较弱
const WEAK =
  /\bcodes?\b|\bpins?\b|\btokens?\b|\bc[oó]digo\b|\bcodice\b|\bkode\b|(?<![A-Za-zА-Яа-яЁё])(?:код|ключ)(?![A-Za-zА-Яа-яЁё])|κωδ|कोड|รหัส|رمز|(?<!\p{L})mã(?!\p{L})/giu;
// 这些词旁边的数字是单号、金额、电话等，不是验证码
const NEGATIVE =
  /\b(?:orders?|invoice|tracking|waybill|receipt|reservation|booking|ticket|reference|customer|member|fax|zip|postal|address|amount|total|price|balance|points?|promo|coupon|discount|voucher|gift|redeem|offer|checkout|save|license|serial|confirmation\s+(?:number|id)|order\s+(?:number|id)|account\s+(?:number|id)|user\s+id|(?:phone|telephone|mobile)\s+number)\b/gi;
const NEGATIVE_CJK =
  /订单|訂單|快遞|快递|运单|運單|物流|单号|單號|号码|號碼|编号|編號|编码|編碼|代码|代碼|条码|條碼|二维码|二維碼|区号|區號|金额|付款|优惠|優惠|折扣|兑换|兌換|地址|邮编|郵編|积分|積分|余额|餘額|工单|工單|预约|預約|发票|發票|促销|促銷/g;
// “zip code”“promo code”这类组合里的 code 不是验证码
const COMPOUND =
  /\b(?:zip|postal|area|country|promo|coupon|discount|voucher|gift|redeem|status|error|source|sort|swift|tax|dress|color|colour|bar|qr|html|css|referral|invite|campaign|tracking|order|invoice|booking|reservation|ticket|customer|member|product|item|sku|model|serial|flight|route)\s+codes?\b/gi;

// 验证 / 激活类动作词，出现在链接地址或按钮文案里
const ACTION =
  /verif|confirm|activat|validat|authenticat|\bauth\b|oauth|token|reset|invit|accept|complet|regist|sign[\s_-]?up|unlock|magic|continue|callback|激活|验证|驗證|確認|确认|注册|註冊|登入|登录|認証|인증/i;
// 带长随机串的参数：签名链接、魔法链接
const TOKEN_PARAM =
  /[?&#](?:access_?token|refresh_?token|id_?token|token|code|key|hash|sig|signature|verify|verification|confirmation|confirm|otp|ticket|state|auth|nonce|secret)=[a-z0-9%._~-]{12,}|[?&][a-z]=[a-z0-9%_-]{16,}/i;
// 退订、隐私、社交、客服、文章等与“关键链接”无关的地址
const LINK_SKIP =
  /unsubscribe|opt[\s_-]?out|(?:email|notification|communication)\s*preferences?|manage\s+(?:email|notification|subscription)|subscription\s+center|mailing\s+list|privacy|\b(?:terms|conditions|legal)\b|view\s+(?:this\s+)?(?:email\s+)?(?:in\s+)?(?:a\s+)?(?:web\s+)?browser|online\s+version|web\s+version|webversion|browser[\s_-]?link|showinbrowser|display[\s_-]?online|(?:^|[./])(?:www\.)?(?:facebook|fb|twitter|t\.co|x|instagram|linkedin|youtube|youtu|tiktok|pinterest|telegram|t\.me|discord|threads|bsky|mastodon|weibo|reddit)\.(?:com|net|org|app|gg|dev|me|tv|io)|app\.store|apps\.apple|play\.google|\/\/(?:support|help|docs|developers?|community|forums?)\.|\/support(?:[/?.\s-]|$)|help[\s_-]?center|\/help(?:[/?.\s-]|$)|\/faq\b|\/contact(?:[/?.\s-]|$)|\/kb(?:[/?.\s-]|$)|\/docs(?:[/?.\s-]|$)|\/blog(?:[/?.\s-]|$)|\/news(?:letter)?(?:[/?.\s-]|$)|\/articles?\/|\/careers\b|\/about\b|\/press\b|退订|退訂|取消订阅|取消訂閱|隐私|隱私/i;
const ASSET =
  /\.(?:png|jpe?g|gif|svg|webp|bmp|ico|css|m?js|woff2?|ttf|eot|otf|mp[34]|pdf)(?:[?#]|$)/i;
const GENERIC_LABEL =
  /^(?:click\s*here|here|this\s+(?:link|url)|learn\s*more|read\s*more|view\s*(?:this|it|online|in\s*(?:a\s+)?browser)|open|link|url|继续|繼續|点击这里|點擊這裡|点此|查看|了解更多|查看详情|立即查看|確認する)$/i;
const ANCHOR = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;

function decodeEntities(value: string): string {
  return value.replace(
    /&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g,
    (whole: string, body: string) => {
      if (body[0] !== "#") return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
      const point =
        body[1] === "x" || body[1] === "X"
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
      return point > 0 && point <= 0x10ffff
        ? String.fromCodePoint(point)
        : whole;
    },
  );
}

function tidy(line: string): string {
  return line.replace(INVISIBLE, "").replace(BLANK, " ").trim();
}

/** HTML → 按行的纯文本：去掉样式、脚本和标签，块级标签换成换行，解码实体。 */
function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->|<![^>]*>/gi, " ")
      .replace(
        /<(style|script|head|noscript|template|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
        " ",
      )
      // 逐位拆到多个单元格里的验证码先拼回连续数字
      .replace(/<(td|th|div)\b[^>]*>\s*(\d)\s*<\/\1\s*>/gi, "$2")
      .replace(BLOCK_TAG, "\n")
      .replace(/<\/(?:td|th)\s*>/gi, " ")
      .replace(/<\/?[a-zA-Z][^>]*>/g, ""),
  )
    .split("\n")
    .map(tidy)
    .filter(Boolean)
    .join("\n");
}

const linesOf = (value: string | null | undefined): string[] =>
  (value ?? "").replace(/\r\n?/g, "\n").split("\n").map(tidy).filter(Boolean);

/** 主题在最前，其次纯文本、HTML 转出的文本；同一行只保留一次，避免多版本正文把出现次数翻倍。 */
function buildText(source: Source) {
  const seen = new Set<string>(),
    lines: string[] = [];
  const add = (part: string[]) => {
    for (const line of part)
      if (!seen.has(line)) {
        seen.add(line);
        lines.push(line);
      }
  };
  add(linesOf(source.subject));
  const subjectLines = lines.length;
  add(linesOf(source.text));
  add(source.html ? htmlToText(source.html).split("\n") : []);
  return { lines, subjectLines };
}

// 地址和邮箱里的数字不算验证码
const ADDRESS =
  /https?:\/\/\S+|www\.\S+|[^\s@,;:<>()"']+@[^\s@,;:<>()"']+\.[A-Za-z]{2,}/g;

function keywordHits(context: string, base: number): Hit[] {
  const hits: Hit[] = [];
  const at = (match: RegExpExecArray) => base + (match.index ?? 0);
  const record = (kind: Hit["kind"], match: RegExpExecArray) =>
    hits.push({ kind, start: at(match), end: at(match) + match[0].length });
  for (const pattern of [NEGATIVE, NEGATIVE_CJK, COMPOUND])
    for (const match of context.matchAll(pattern)) record("negative", match);
  const claimed = (match: RegExpExecArray, afterNegative = false) => {
    const start = at(match);
    return hits.some(
      (hit) =>
        hit.kind === "negative" &&
        ((start < hit.end && start + match[0].length > hit.start) ||
          (afterNegative &&
            start - hit.end >= 0 &&
            start - hit.end <= 3 &&
            /^[\s:,#._-]*$/.test(context.slice(hit.end - base, start - base)))),
    );
  };
  for (const match of context.matchAll(STRONG))
    if (!claimed(match)) record("strong", match);
  // 紧跟在否定词后面的 code（promo code）不算证据
  for (const match of context.matchAll(WEAK))
    if (!claimed(match, true)) record("weak", match);
  return hits;
}

const isYear = (value: number) => value >= 1900 && value <= 2100;
// 验证字样与数字之间只隔着这些词（code is 482913、codes: 11111 22222）时算紧挨着
const LINK_WORDS =
  /\b(?:is|the|your|this|that|below|above|follows|please|use|enter|and|or|with|for|to|of|in|as|at|on|it|you|we)\b/gi;
function dateLike(raw: string): boolean {
  const match =
    /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw) ??
    /^(\d{1,2})[- ](\d{1,2})[- ](\d{2,4})$/.exec(raw);
  if (!match) return false;
  const [a, b, c] = match.slice(1).map(Number);
  return match[1].length === 4
    ? isYear(a) && b <= 12 && c <= 31
    : a <= 31 && b <= 12 && (c <= 99 || isYear(c));
}

function extractCodes(lines: string[], subjectLines: number): string[] {
  const starts: number[] = [],
    masked = lines.map((line) => line.replace(ADDRESS, " "));
  let text = "";
  for (const line of masked) {
    starts.push(text.length);
    text += line + "\n";
  }
  const next = (line: number) =>
    line + 1 < starts.length ? starts[line + 1] : text.length + 1;
  const matches: {
    raw: string;
    code: string;
    index: number;
    alnum: boolean;
  }[] = [];
  for (const match of text.matchAll(DIGITS))
    matches.push({
      raw: match[0],
      code: match[0].replace(/\D/g, ""),
      index: match.index ?? 0,
      alnum: false,
    });
  for (const match of text.matchAll(ALNUM))
    matches.push({
      raw: match[0],
      code: match[0],
      index: match.index ?? 0,
      alnum: true,
    });
  const occurrences = new Map<string, number>();
  for (const match of matches)
    occurrences.set(match.code, (occurrences.get(match.code) ?? 0) + 1);

  const best = new Map<string, number>();
  for (const { raw, code, index, alnum } of matches) {
    const end = index + raw.length,
      length = code.length;
    if (length < 4 || length > 8 || dateLike(raw)) continue;
    let line = 0;
    while (line + 1 < starts.length && starts[line + 1] <= index) line++;
    // 上文最多看到上一行，下文最多看到下一行
    const from = Math.max(line ? starts[line - 1] : 0, index - 40);
    const before = keywordHits(text.slice(from, index), from);
    const after = keywordHits(
      text.slice(end, Math.min(next(line + 1), end + 25)),
      end,
    );
    const nearest = (list: Hit[], nearer: (a: number, b: number) => boolean) =>
      list.reduce<Hit | null>(
        (chosen, hit) =>
          !chosen || nearer(hit.start, chosen.start) ? hit : chosen,
        null,
      );
    // 离数字最近的词说了算：旁边是“订单号”就不是验证码
    if (nearest(before, (a, b) => a > b)?.kind === "negative") continue;
    if (
      nearest(after, (a, b) => a < b)?.kind === "negative" &&
      !before.some((hit) => hit.kind !== "negative")
    )
      continue;

    let score = 0,
      labeled = false,
      strong = false;
    // 隔着 is、冒号等仍算紧挨着；隔着完整句子就不算
    const adjacent = (hit: Hit) =>
      index - hit.end <= 24 &&
      !/[A-Za-z]{2,}/.test(text.slice(hit.end, index).replace(LINK_WORDS, ""));
    for (const hit of before)
      if (hit.kind !== "negative") {
        labeled = true;
        strong ||= hit.kind === "strong";
        score = Math.max(
          score,
          (hit.kind === "strong" ? 6 : 3) + (adjacent(hit) ? 2 : 0),
        );
      }
    for (const hit of after)
      if (hit.kind !== "negative") {
        labeled = true;
        strong ||= hit.kind === "strong";
        score = Math.max(score, hit.kind === "strong" ? 4 : 1.5);
      }
    // 字母数字混合的口令最容易和优惠码混淆，必须有明确的验证字样
    if (alnum && !strong) continue;
    if (
      !labeled &&
      (PHONE_LIKE.test(raw) || (length === 4 && isYear(Number(code))))
    )
      continue;
    if (PHONE_LIKE.test(raw) && !strong) continue;
    // 独立成行、反复出现，是验证码的典型排版
    if (text.slice(starts[line], next(line)).trim() === raw) score += 3;
    score += 1.5 * Math.min(occurrences.get(code)! - 1, 2);
    score += alnum ? 1 : length === 6 ? 1 : 0.5;
    if (index < (subjectLines ? next(subjectLines - 1) : 0)) score += 4;
    if (score >= MIN_CODE_SCORE)
      best.set(code, Math.max(best.get(code) ?? 0, score));
  }
  return [...best.keys()]
    .sort((a, b) => best.get(b)! - best.get(a)!)
    .slice(0, MAX_ITEMS);
}

function attribute(markup: string, name: string): string {
  const match = new RegExp(
    "\\b" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'>]+))",
    "i",
  ).exec(markup);
  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : "";
}

function cleanUrl(raw: string): string | null {
  let url = raw
    .replace(/\s+/g, "")
    .replace(/[.,;:!?'"*_<>\])）】》」』]+$/, "");
  while (
    url.endsWith(")") &&
    (url.match(/\)/g)?.length ?? 0) > (url.match(/\(/g)?.length ?? 0)
  )
    url = url.slice(0, -1);
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    return new URL(url).hostname.includes(".") ? url : null;
  } catch {
    return null;
  }
}

/** 营销平台的跳转链接若原样带着目标地址，换成目标地址，复制出来才能直接用。 */
function unwrap(url: string): string | null {
  try {
    for (const key of [
      "url",
      "u",
      "target",
      "redirect",
      "to",
      "dest",
      "destination",
      "link",
    ]) {
      const match = new RegExp(
        "[?&]" + key + "=(https?%3a%2f%2f|https?://)[^&]*",
        "i",
      ).exec(new URL(url).search);
      if (match) {
        const target = decodeURIComponent(match[0].slice(key.length + 2));
        if (cleanUrl(target)) return target;
      }
    }
  } catch {
    // 地址里的目标参数损坏时保留原链接
  }
  return null;
}

function displayLabel(text: string, url: string): string {
  const label = text.replace(BLANK, " ").trim();
  if (label && label.length <= LABEL_LIMIT && !GENERIC_LABEL.test(label))
    return label;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function scoreLink(link: Link): number {
  let url: URL;
  try {
    url = new URL(link.url);
  } catch {
    return -Infinity;
  }
  if (
    ASSET.test(link.url) ||
    LINK_SKIP.test(link.url) ||
    LINK_SKIP.test(link.text)
  )
    return -Infinity;
  let score = 0;
  // 只有域名首页的不是关键链接
  if (!url.pathname.replace(/^\/+|\/+$/g, "") && !url.search) score -= 2;
  if (ACTION.test(url.pathname)) score += 2.5;
  if (TOKEN_PARAM.test(url.search + url.hash)) score += 2.5;
  if (link.text.length <= 60 && ACTION.test(link.text)) score += 2.5;
  if (
    url.pathname
      .split("/")
      .some(
        (part) => part.length >= 20 && /[a-z]/i.test(part) && /\d/.test(part),
      )
  )
    score += 1;
  if (link.button) score += 1.5;
  return score;
}

function extractLinks(source: Source): EmailLink[] {
  const found = new Map<string, Link>();
  const add = (raw: string, text: string, button = false) => {
    const url = cleanUrl(decodeEntities(raw));
    if (!url) return;
    const target = (unwrap(url) ?? url) as string;
    const previous = found.get(target);
    if (!previous || (button && !previous.button))
      found.set(target, {
        url: target,
        text,
        label: displayLabel(text, target),
        button,
      });
  };
  for (const match of (source.html ?? "").matchAll(ANCHOR)) {
    const text =
      htmlToText(match[2]).split("\n")[0] ?? attribute(match[2], "alt");
    add(
      attribute(match[1], "href"),
      text,
      /\b(?:btn|button|cta)[\s"'_-]/i.test(attribute(match[1], "class")),
    );
  }
  // 纯文本邮件没有按钮，同一行里地址前面的文字就是它的“文案”
  const plain = source.text ?? "";
  for (const match of plain.matchAll(/\bhttps?:\/\/[^\s<>"'`]+/gi)) {
    const prefix = plain
      .slice(plain.lastIndexOf("\n", match.index) + 1, match.index)
      .replace(/^[\s>*\-•·]+/, "")
      .replace(/[\s:：=·\-—>]+$/, "")
      .trim();
    add(match[0], prefix.length <= 60 ? prefix : "");
  }
  const ranked = [...found.values()]
    .map((link, order) => ({ link, order, score: scoreLink(link) }))
    .sort((a, b) => b.score - a.score || a.order - b.order);
  const kept = ranked.filter((item) => item.score > -Infinity);
  const picked = ranked.filter((item) => item.score >= MIN_LINK_SCORE);
  // 一封邮件只有一个链接时，它多半就是要点
  return (picked.length ? picked : kept.length === 1 ? kept : [])
    .slice(0, MAX_ITEMS)
    .map((item) => ({ url: item.link.url, label: item.link.label }));
}

export function extractHighlights(source: Source): Highlights {
  const { lines, subjectLines } = buildText(source);
  return {
    codes: extractCodes(lines, subjectLines),
    links: extractLinks(source),
  };
}
