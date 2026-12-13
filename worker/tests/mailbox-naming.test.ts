import { describe, expect, it } from "vitest";
import { generateMailboxLocalPart } from "../src/mailbox-naming";

describe("generateMailboxLocalPart", () => {
  it("matches the mailbox local-part grammar over many samples", () => {
    for (let i = 0; i < 200; i++) {
      expect(generateMailboxLocalPart()).toMatch(/^[a-z0-9][a-z0-9._-]{0,63}$/);
    }
  });

  it("produces both dotted and joined forms", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(generateMailboxLocalPart());
    expect([...seen].some((s) => s.includes("."))).toBe(true);
    expect([...seen].some((s) => !s.includes("."))).toBe(true);
  });

  it("mostly carries a numeric suffix and stays diverse", () => {
    const seen = new Set<string>();
    let withDigits = 0;
    for (let i = 0; i < 200; i++) {
      const value = generateMailboxLocalPart();
      seen.add(value);
      if (/\d/.test(value)) withDigits++;
    }
    // 拼音与英文各半 + 70% 数字后缀
    expect(withDigits).toBeGreaterThan(100);
    expect(seen.size).toBeGreaterThan(50);
  });
});
