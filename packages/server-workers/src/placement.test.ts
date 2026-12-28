import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { healthResponse } from "./placement.js";

it("reports the version of the package that is deployed", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  expect(healthResponse(new Request("https://worker.example/health")).headers.get("x-syrinx-version")).toBe(version);
});
