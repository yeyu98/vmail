import { eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { mailboxes } from "./database/schema";
import { faker } from "@faker-js/faker/locale/en";

// 仿真人邮箱命名：替代一眼可辨的随机十六进制本地部分。
// 西方名走 faker（维护良好的大名字数据集），中文名走拼音音节组合
// （姓氏是天然封闭集合，名由常用音节 1-2 个组合，空间组合式增长），
// 输出形如 emma.miller92@ / wang.lei1988@ / chen.yuhang@。

// 常见拼音姓（现实约束下的封闭集合）
const PINYIN_SURNAMES = [
  "wang", "li", "zhang", "chen", "liu", "yang", "huang", "zhao", "wu", "zhou",
  "xu", "sun", "ma", "zhu", "hu", "guo", "lin", "he", "gao", "luo",
  "zheng", "liang", "xie", "song", "tang", "han", "feng", "deng", "cao", "zeng",
  "peng", "xiao", "cai", "pan", "tian", "dong", "yuan", "yu", "ye", "du",
  "su", "wei", "cheng", "lu", "ding", "shen", "ren", "yao", "jiang", "cui",
  "zhong", "tan", "lu", "mo", "qiu", "qin", "lei", "hou", "bai", "duan",
];

// 常用名字音节（组合原子）
const GIVEN_SYLLABLES = [
  "wei", "lei", "ming", "hao", "yu", "jia", "jun", "zhe", "han", "xin",
  "yue", "ting", "shan", "rui", "bo", "yang", "fan", "hang", "qi", "ke",
  "le", "nan", "tao", "ran", "qing", "xi", "ze", "fang", "feng", "hua",
  "hui", "jing", "lan", "li", "lian", "lin", "ling", "long", "mei", "meng",
  "ning", "ping", "qian", "qiang", "qiu", "rong", "sheng", "shi", "shu", "song",
  "tian", "wan", "wen", "xia", "xiang", "xiao", "xuan", "ya", "yan", "yao",
  "yi", "yin", "ying", "yong", "you", "yun", "zhan", "zhao", "zhen", "zhi",
  "zhong", "zhuo", "an", "en", "he", "kai", "kang", "la", "nuo", "pei",
];

function pick<T>(list: readonly T[]): T {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return list[buf[0] % list.length];
}

function randomByte(): number {
  return crypto.getRandomValues(new Uint8Array(1))[0];
}

function sanitize(part: string): string {
  return part.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function digits(n: number): string {
  const buf = new Uint8Array(n);
  crypto.getRandomValues(buf);
  let s = "";
  for (const b of buf) s += String(b % 10);
  return s;
}

// 参考主流厂商与真实用户习惯：本地部分总长控制在 11~15 字符
const MAX_LOCAL_PART = 15;
const MIN_LOCAL_PART = 11;

// 数字后缀：每次必带，长度随名字剩余预算伸缩并保证总长达到下限；预算充足时 40% 用“年份+尾数”（如 1992832）
function applySuffix(base: string): string {
  const budget = Math.max(2, MAX_LOCAL_PART - base.length);
  const minLen = Math.max(2, Math.min(budget, MIN_LOCAL_PART - base.length));
  const roll = randomByte();
  if (roll < 102 && budget >= 8) {
    const afterYear = Math.min(
      budget - 4,
      Math.max(minLen - 4, 2 + (randomByte() % 3)),
    );
    return base + String(1985 + (randomByte() % 21)) + digits(afterYear);
  }
  return base + digits(Math.max(Math.min(2 + (randomByte() % 7), budget), minLen));
}

// 西方名：faker 大数据集，单名或“名+姓首字母”，保持短形（不带点号）
function westernLocalPart(): string {
  const first = sanitize(faker.person.firstName());
  const last = sanitize(faker.person.lastName()).slice(0, 1);
  if (!first) return pinyinLocalPart();
  const base = randomByte() < 160 ? first : `${first}${last}`;
  return applySuffix(base);
}

// 拼音中文名：姓 + 1 个名音节，或姓 + 名首字母（如 zhouy）
function pinyinLocalPart(): string {
  const surname = pick(PINYIN_SURNAMES);
  const syllable = pick(GIVEN_SYLLABLES);
  const given = randomByte() < 160 ? syllable : syllable.slice(0, 1);
  return applySuffix(`${surname}${given}`);
}

export function generateMailboxLocalPart(): string {
  // 中西各半，混合出现更接近真实注册分布
  return randomByte() % 2 === 0 ? westernLocalPart() : pinyinLocalPart();
}

// 分配未占用的仿真人地址；连续碰撞时最多重试 5 次
export async function allocateMailboxAddress(
  db: DrizzleD1Database,
  domain: string,
): Promise<string | null> {
  for (let i = 0; i < 5; i++) {
    const candidate = `${generateMailboxLocalPart()}@${domain}`;
    const taken = (
      await db
        .select({ address: mailboxes.address })
        .from(mailboxes)
        .where(eq(mailboxes.address, candidate))
        .limit(1)
    )[0];
    if (!taken) return candidate;
  }
  return null;
}
