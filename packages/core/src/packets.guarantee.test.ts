import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { PipelineBusImpl, Route } from "./pipeline-bus.js";
import { VoiceAgentSession } from "./voice-agent-session.js";
import type { VoicePacket } from "./packets.js";
import { collectPackets } from "./testing.js";
import { settle } from "./test-helpers.js";

const sourceRoot = fileURLToPath(new URL(".", import.meta.url));

const closedUnionSwitches = new Set(["interaction-coordinator.ts", "policies/rule-based.ts"]);

const unknownPacket = {
  kind: "acme.frame",
  contextId: "ctx-1",
  timestampMs: 1,
  payload: { vendor: "acme" },
} satisfies VoicePacket & { readonly payload: { readonly vendor: string } };

function sourceFiles(): string[] {
  return readdirSync(sourceRoot, { recursive: true, encoding: "utf8" })
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts"));
}

function switchBody(source: string, openingBrace: number): string {
  let depth = 0;
  for (let i = openingBrace; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openingBrace + 1, i);
    }
  }
  return source.slice(openingBrace + 1);
}

function exhaustiveKindSwitchLines(source: string): number[] {
  const lines: number[] = [];
  const pattern = /switch\s*\(\s*[A-Za-z_$][\w$]*\.kind\s*\)\s*\{/g;
  for (const match of source.matchAll(pattern)) {
    const openingBrace = (match.index ?? 0) + match[0].length - 1;
    const body = switchBody(source, openingBrace);
    const defaultBranch = /\bdefault\s*:[\s\S]*/.exec(body)?.[0] ?? "";
    if (/:\s*never\b|assertNever\s*\(|exhaustive\s*\(/.test(defaultBranch)) {
      lines.push(source.slice(0, match.index ?? 0).split("\n").length);
    }
  }
  return lines;
}

describe("VoicePacket open-forwarding guarantee", () => {
  it("keeps VoicePacket.kind open to vendor strings", () => {
    expectTypeOf<VoicePacket["kind"]>().toEqualTypeOf<string>();
    const k: VoicePacket["kind"] = "acme.frame";
    expect(k).toBe("acme.frame");
  });

  it("forwards an unknown kind through PipelineBus without errors or drops", async () => {
    const emitted: VoicePacket[] = [];
    const dropped: VoicePacket[] = [];
    const bus = new PipelineBusImpl({
      mainCapacity: 1,
      onMainDrop: (packet) => { dropped.push(packet); },
      onPacket: (_route, packet) => { emitted.push(packet); },
    });
    const received = collectPackets(bus, "acme.frame");
    const pipelineErrors = collectPackets(bus, "pipeline.error");
    const draining = bus.start();

    bus.push(Route.Main, unknownPacket);
    await settle(20);
    bus.stop();
    await draining;

    expect(received).toEqual([unknownPacket]);
    expect(pipelineErrors).toEqual([]);
    expect(dropped).toEqual([]);
    expect(emitted).toEqual([unknownPacket]);
  });

  it("forwards an unknown kind through VoiceAgentSession without throwing or warning", async () => {
    const warningSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const session = new VoiceAgentSession({ plugins: {} });
    const received = collectPackets(session.bus, "acme.frame");

    try {
      await session.start();
      expect(() => session.bus.push(Route.Main, unknownPacket)).not.toThrow();
      await settle(20);
      expect(received).toEqual([unknownPacket]);
      expect(warningSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      await session.close();
      warningSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("rejects exhaustive VoicePacket kind switches in core source", () => {
    const found = sourceFiles().flatMap((file) =>
      exhaustiveKindSwitchLines(readFileSync(`${sourceRoot}/${file}`, "utf8")).map((line) => ({ file, line })),
    );

    expect(sourceFiles()).toContain("pipeline-bus.ts");
    expect(found.filter(({ file }) => !closedUnionSwitches.has(file))).toEqual([]);
  });
});
