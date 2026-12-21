import { describe, expect, it } from "vitest";
import { isCustomHeaderTarget, parseCookieHeader } from "./headers";

describe("isCustomHeaderTarget", () => {
  it("allows the scraped origin and its HTTPS upgrade, and nothing else", () => {
    const cases: Array<[label: string, scope: string, url: string, allowed: boolean]> = [
      ["same origin", "https://docs.example.com/a", "https://docs.example.com/b", true],
      [
        "origin given as scope",
        "https://docs.example.com",
        "https://docs.example.com/x",
        true,
      ],
      ["upgrade to https", "http://docs.example.com/", "https://docs.example.com/", true],
      [
        "downgrade to http",
        "https://docs.example.com/",
        "http://docs.example.com/",
        false,
      ],
      ["other host", "https://docs.example.com/", "https://cdn.example.com/", false],
      ["parent domain", "https://docs.example.com/", "https://example.com/", false],
      [
        "other port",
        "https://docs.example.com/",
        "https://docs.example.com:8443/",
        false,
      ],
      ["unparsable URL", "https://docs.example.com/", "not a url", false],
    ];

    for (const [label, scope, url, allowed] of cases) {
      expect.soft(isCustomHeaderTarget(scope, url), label).toBe(allowed);
    }
  });
});

describe("parseCookieHeader", () => {
  it("splits a Cookie header into its cookies", () => {
    expect(parseCookieHeader(" session=abc; token=a=b ;flag; =orphan;")).toEqual([
      { name: "session", value: "abc" },
      { name: "token", value: "a=b" },
      { name: "flag", value: "" },
    ]);
  });
});
