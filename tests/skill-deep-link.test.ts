import { test, expect } from "vitest";
import {
  getSkillDeepLinkAccess,
  parseSkillDeepLink,
} from "@/lib/skill-deep-link.ts";
import type { User } from "@/types/index.ts";

const externalUser: User = {
  id: "external",
  name: "External",
  email: "external@example.com",
  activeCompanyId: "42",
};
const internalUser: User = {
  ...externalUser,
  id: "internal",
  activeCompanyId: "0",
};

test("parses a single-SKILL.md install link", () => {
  const source = "https://cdn.example.com/SKILL.md?version=2&channel=stable";
  const link = `ftai://skills/install?name=demo-skill&url=${encodeURIComponent(source)}`;

  expect(parseSkillDeepLink(link)).toStrictEqual({
    kind: "install",
    request: { name: "demo-skill", url: source },
  });
});

test("accepts an HTTP skill document URL", () => {
  const source = "http://skills.example.test/SKILL.md";
  const link = `ftai://skills/install?name=demo-skill&url=${encodeURIComponent(source)}`;

  expect(parseSkillDeepLink(link)).toStrictEqual({
    kind: "install",
    request: { name: "demo-skill", url: source },
  });
});

test("parses and normalizes an optional SSO origin", () => {
  const source = "https://cdn.example.com/SKILL.md";
  const link = new URL("ftai://skills/install");
  link.searchParams.set("name", "demo-skill");
  link.searchParams.set("url", source);
  link.searchParams.set("origin", "HTTP://INTRANET.EXAMPLE:80/");

  expect(parseSkillDeepLink(link.toString())).toStrictEqual({
    kind: "install",
    request: {
      name: "demo-skill",
      url: source,
      origin: "http://intranet.example",
    },
  });
});

test("rejects unauthenticated requests and external-user origin requests as a whole", () => {
  const plainRequest = { name: "demo", url: "https://example.com/SKILL.md" };
  const originRequest = { ...plainRequest, origin: "http://intranet.example:7777" };

  expect(getSkillDeepLinkAccess(plainRequest, null, false)).toBe("authenticationRequired");
  expect(getSkillDeepLinkAccess(originRequest, externalUser, true)).toBe("internalOriginRequired");
  expect(getSkillDeepLinkAccess(plainRequest, externalUser, true)).toBe("allowed");
  expect(getSkillDeepLinkAccess(originRequest, internalUser, true)).toBe("allowed");
});

test("ignores unrelated ftai and web links", () => {
  expect(parseSkillDeepLink("ftai://threads/new")).toStrictEqual({ kind: "ignored" });
  expect(parseSkillDeepLink("https://example.com/skills/install")).toStrictEqual({ kind: "ignored" });
});

test("rejects unsafe or ambiguous skill install parameters", () => {
  const invalidLinks = [
    "ftai://skills/install?name=Demo&url=https%3A%2F%2Fexample.com%2FSKILL.md",
    "ftai://skills/install?name=demo&url=ftp%3A%2F%2Fexample.com%2FSKILL.md",
    "ftai://skills/install?name=demo&url=https%3A%2F%2Fuser%3Asecret%40example.com%2FSKILL.md",
    "ftai://skills/install?name=demo",
    "ftai://skills/install?name=demo&name=other&url=https%3A%2F%2Fexample.com%2FSKILL.md",
    "ftai://skills/install?name=demo&url=https%3A%2F%2Fexample.com%2FSKILL.md&origin=ftp%3A%2F%2Fintranet.example",
    "ftai://skills/install?name=demo&url=https%3A%2F%2Fexample.com%2FSKILL.md&origin=http%3A%2F%2Fintranet.example%2Fapi",
    "ftai://skills/install?name=demo&url=https%3A%2F%2Fexample.com%2FSKILL.md&origin=http%3A%2F%2Fintranet.example&origin=http%3A%2F%2Fother.example",
  ];

  for (const link of invalidLinks) {
    expect(parseSkillDeepLink(link)).toStrictEqual({ kind: "invalid" });
  }
});
