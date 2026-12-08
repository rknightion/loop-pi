import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const biomeConfigPath = join(root, "biome.json");
const biomeBin = join(root, "node_modules", ".bin", "biome");

interface BiomeConfig {
  linter?: {
    rules?: {
      suspicious?: {
        noExplicitAny?: string;
      };
    };
  };
  overrides?: Array<{
    includes?: string[];
    linter?: {
      rules?: {
        suspicious?: {
          noExplicitAny?: string;
        };
      };
    };
  }>;
}

test("biome.json enforces noExplicitAny globally and lists only existing legacy files in overrides", () => {
  const config = JSON.parse(readFileSync(biomeConfigPath, "utf8")) as BiomeConfig;
  assert.equal(config.linter?.rules?.suspicious?.noExplicitAny, "error");
  const ratchetEntries = (config.overrides ?? [])
    .filter((entry) => entry.linter?.rules?.suspicious?.noExplicitAny === "off")
    .flatMap((entry) => entry.includes ?? []);
  assert.ok(ratchetEntries.length > 0, "expected explicit legacy ratchet entries");
  for (const rel of ratchetEntries) {
    assert.ok(!rel.includes("*"), `ratchet entry must name an explicit file, not a glob: ${rel}`);
    assert.ok(existsSync(join(root, rel)), `stale ratchet entry does not exist: ${rel}`);
  }
});

test("biome rejects newly added `as any` in extensions/ while accepting typed code", () => {
  const scratch = mkdtempSync(join(tmpdir(), "biome-ratchet-"));
  try {
    copyFileSync(biomeConfigPath, join(scratch, "biome.json"));
    mkdirSync(join(scratch, "extensions"), { recursive: true });
    writeFileSync(join(scratch, "extensions", "bad.ts"), "export const value = 1 as any;\n");
    writeFileSync(join(scratch, "extensions", "good.ts"), "export const value: number = 1;\n");

    const bad = spawnSync(biomeBin, ["lint", "--diagnostic-level=error", "extensions/bad.ts"], {
      cwd: scratch,
      encoding: "utf8",
    });
    assert.notEqual(bad.status, 0, "expected Biome to reject new `as any`");
    assert.match(`${bad.stdout}\n${bad.stderr}`, /lint\/suspicious\/noExplicitAny/);

    const good = spawnSync(biomeBin, ["lint", "--diagnostic-level=error", "extensions/good.ts"], {
      cwd: scratch,
      encoding: "utf8",
    });
    assert.equal(good.status, 0, `expected typed file to pass Biome: ${good.stdout}\n${good.stderr}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
