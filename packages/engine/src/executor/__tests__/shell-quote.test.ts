import { afterEach, describe, expect, it } from "vitest";
import { quoteShellArg } from "../shell-quote.js";

const realPlatform = process.platform;

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  Object.defineProperty(process, "platform", { value: platform });
  try {
    return run();
  } finally {
    Object.defineProperty(process, "platform", { value: realPlatform });
  }
}

afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
});

describe("quoteShellArg", () => {
  it("single-quotes for POSIX shells", () => {
    withPlatform("linux", () => {
      expect(quoteShellArg("HEAD")).toBe("'HEAD'");
    });
  });

  it("escapes embedded single quotes for POSIX shells", () => {
    withPlatform("linux", () => {
      expect(quoteShellArg("it's")).toBe("'it'\\''s'");
    });
  });

  it("double-quotes for cmd.exe on win32", () => {
    withPlatform("win32", () => {
      expect(quoteShellArg("HEAD")).toBe('"HEAD"');
    });
  });

  it("escapes embedded double quotes for cmd.exe on win32", () => {
    withPlatform("win32", () => {
      expect(quoteShellArg('a"b')).toBe('"a\\"b"');
    });
  });

  it("keeps the git ^{commit} suffix intact inside double quotes on win32", () => {
    withPlatform("win32", () => {
      expect(quoteShellArg("HEAD^{commit}")).toBe('"HEAD^{commit}"');
    });
  });

  it("quotes the same ref differently per platform", () => {
    const ref = "origin/main..HEAD";
    expect(withPlatform("linux", () => quoteShellArg(ref))).toBe(`'${ref}'`);
    expect(withPlatform("win32", () => quoteShellArg(ref))).toBe(`"${ref}"`);
  });
});
