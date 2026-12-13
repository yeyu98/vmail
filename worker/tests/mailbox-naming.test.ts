import { describe, expect, it } from "vitest";
import { generateMailboxLocalPart } from "../src/mailbox-naming";

describe("generateMailboxLocalPart", () => {
  it("matches the mailbox local-part grammar over many samples", () => {
    for (let i = 0; i < 200; i++) {
      expect(generateMailboxLocalPart()).toMatch(/^[a-z0-9][a-z0-9._-]{0,63}$/);
    }
  });

  it("never contains a dot separator", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(generateMailboxLocalPart());
    expect([...seen].some((s) => s.includes("."))).toBe(false);
  });

  it("always carries a numeric suffix and stays diverse", () => {
    const seen = new Set<string>();
    let withDigits = 0;
    for (let i = 0; i < 200; i++) {
      const value = generateMailboxLocalPart();
      seen.add(value);
      if (/\d/.test(value)) withDigits++;
    }
    // 拼音与英文各半，每次必带数字
    expect(withDigits).toBe(200);
    expect(seen.size).toBeGreaterThan(50);
  });

  it("keeps the local part between 11 and 15 characters", () => {
    for (let i = 0; i < 200; i++) {
      expect(generateMailboxLocalPart().length).toBeGreaterThanOrEqual(11);
      expect(generateMailboxLocalPart().length).toBeLessThanOrEqual(15);
    }
  });
});
