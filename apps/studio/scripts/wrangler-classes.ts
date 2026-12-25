import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface DeclaredDurableObject {
  readonly worker: string;
  readonly className: string;
  readonly source: string;
}

export function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    const next = text[i + 1];
    if (inLine) {
      if (c === "\n") {
        inLine = false;
        out += c;
      }
      continue;
    }
    if (inBlock) {
      if (c === "*" && next === "/") {
        inBlock = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === "\\") {
        const escaped = text[i + 1];
        if (escaped !== undefined) out += escaped;
        i += 1;
        continue;
      }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && next === "/") {
      inLine = true;
      i += 1;
      continue;
    }
    if (c === "/" && next === "*") {
      inBlock = true;
      i += 1;
      continue;
    }
    out += c;
  }
  return out;
}

export function durableObjectClassesIn(configText: string, source: string): readonly DeclaredDurableObject[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(configText));
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const config = parsed as { name?: unknown; durable_objects?: { bindings?: unknown } };
  const worker = typeof config.name === "string" ? config.name : source;
  const bindings = config.durable_objects?.bindings;
  if (!Array.isArray(bindings)) return [];
  const seen = new Set<string>();
  const classes: DeclaredDurableObject[] = [];
  for (const binding of bindings as readonly unknown[]) {
    if (typeof binding !== "object" || binding === null) continue;
    const className = (binding as { class_name?: unknown }).class_name;
    if (typeof className !== "string" || className === "" || seen.has(className)) continue;
    seen.add(className);
    classes.push({ worker, className, source });
  }
  return classes;
}

const WORKSPACE_DIRS = ["packages", "examples", "apps"] as const;

export function readDeclaredDurableObjects(root: string): readonly DeclaredDurableObject[] {
  const found: DeclaredDurableObject[] = [];
  for (const dir of WORKSPACE_DIRS) {
    let entries: readonly string[];
    try {
      entries = readdirSync(join(root, dir));
    } catch {
      continue;
    }
    for (const entry of entries.slice().sort()) {
      const source = `${dir}/${entry}/wrangler.jsonc`;
      const path = join(root, dir, entry, "wrangler.jsonc");
      try {
        if (!statSync(path).isFile()) continue;
        found.push(...durableObjectClassesIn(readFileSync(path, "utf8"), source));
      } catch {
        continue;
      }
    }
  }
  return found;
}
