import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const srcDir = path.dirname(fileURLToPath(import.meta.url));

describe("edge safety (grok)", () => {
  it("src/ contains no Buffer, process, or node:* imports", () => {
    const forbidden = [
      /\bfrom\s+["']node:/,
      /\brequire\s*\(\s*["']node:/,
      /\bglobalThis\.Buffer\b/,
      /\bglobalThis\.process\b/,
      /\bprocess\.env\b/,
      /\bBuffer\.from\b/,
      /\bBuffer\.alloc\b/,
    ];
    const sourceFiles = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter(
      (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
    );
    expect(sourceFiles).toContain("from-grok-realtime.ts");
    const hits: string[] = [];
    for (const file of sourceFiles) {
      const text = readFileSync(path.join(srcDir, file), "utf8");
      for (const pattern of forbidden) {
        if (pattern.test(text)) hits.push(`${file}: ${pattern.source}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
