import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resolveVendoredExtensionPackageJson } from "../pi-extension-resolution.js";

const dirs: string[] = [];
function fixture(layout: "dist" | "nested" | "wrong-name" | "none"): { root: string; moduleUrl: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-ext-resolve-"));
  dirs.push(root);
  const modulePath = layout === "nested" ? join(root, "dist", "commands", "bin.js") : join(root, "dist", "bin.js");
  mkdirSync(join(modulePath, ".."), { recursive: true });
  writeFileSync(modulePath, "");
  if (layout !== "none") {
    const pkgDir = join(root, "dist", "pi-claude-cli");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: layout === "wrong-name" ? "@other/pi-claude-cli" : "@fusion/pi-claude-cli" }),
    );
  }
  return { root, moduleUrl: pathToFileURL(modulePath).href };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("resolveVendoredExtensionPackageJson", () => {
  it("finds the bundled extension staged beside the CLI dist entry", () => {
    const { root, moduleUrl } = fixture("dist");
    expect(resolveVendoredExtensionPackageJson("pi-claude-cli", "@fusion/pi-claude-cli", moduleUrl)).toBe(
      join(root, "dist", "pi-claude-cli", "package.json"),
    );
  });

  it("finds the bundled extension from a nested dist module", () => {
    const { root, moduleUrl } = fixture("nested");
    expect(resolveVendoredExtensionPackageJson("pi-claude-cli", "@fusion/pi-claude-cli", moduleUrl)).toBe(
      join(root, "dist", "pi-claude-cli", "package.json"),
    );
  });

  it("ignores a package.json with a different package name", () => {
    const { moduleUrl } = fixture("wrong-name");
    expect(resolveVendoredExtensionPackageJson("pi-claude-cli", "@fusion/pi-claude-cli", moduleUrl)).toBeNull();
  });

  it("returns null when no bundled package exists", () => {
    const { moduleUrl } = fixture("none");
    expect(resolveVendoredExtensionPackageJson("pi-claude-cli", "@fusion/pi-claude-cli", moduleUrl)).toBeNull();
  });
});
