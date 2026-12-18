import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/*
FNXC:CliRuntime 2026-12-18-09:35:
Published @runfusion/fusion stages the vendored pi extensions under dist/<name>/
and does not publish the private @fusion/* workspace packages, so require.resolve
cannot find them there. Walk up from the module location for the bundled
package.json first, then let callers fall back to Node resolution for monorepo
or other layouts.
*/
export function resolveVendoredExtensionPackageJson(
  packageDirName: string,
  packageName: string,
  moduleUrl: string = import.meta.url,
): string | null {
  const here = dirname(fileURLToPath(moduleUrl));
  for (const rel of [packageDirName, `../${packageDirName}`, `../../${packageDirName}`]) {
    const candidate = resolve(here, rel, "package.json");
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf-8")) as { name?: unknown };
      if (parsed.name === packageName) return candidate;
    } catch {
      // malformed candidate — keep looking
    }
  }
  return null;
}
