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

// 数字后缀：约 70% 带数字（两位数字或年份样式），30% 纯名
function applySuffix(base: string, force = false): string {
  const roll = randomByte();
  if (!force && roll < 77) return base;
  return (
    base +
    (roll % 2 === 0
      ? String((randomByte() % 90) + 10)
      : String(1985 + (randomByte() % 21)))
  );
}

// 西方名：faker 大数据集，点号 / 连写 / 首字母缩写 / 单名
function westernLocalPart(): string {
  const first = sanitize(faker.person.firstName());
  const last = sanitize(faker.person.lastName());
  if (!first || !last) return pinyinLocalPart();
  const style = pick(["dot", "plain", "initial", "firstonly"] as const);
  const base =
    style === "dot"
      ? `${first}.${last}`
      : style === "plain"
        ? `${first}${last}`
        : style === "initial"
          ? `${first}.${last.slice(0, 1)}`
          : first;
  return applySuffix(base, style === "firstonly");
}

// 拼音中文名：姓 + 1-2 个名音节，点号或连写
function pinyinLocalPart(): string {
  const surname = pick(PINYIN_SURNAMES);
  const given =
    randomByte() < 140
      ? pick(GIVEN_SYLLABLES)
      : pick(GIVEN_SYLLABLES) + pick(GIVEN_SYLLABLES);
  const base =
    randomByte() < 128 ? `${surname}.${given}` : `${surname}${given}`;
  return applySuffix(base);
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
