import type { Runtime } from "../options.js";

export function buildTsconfig(runtime: Runtime): string {
  const types = runtime === "cloudflare" ? ["node", "@cloudflare/workers-types"] : ["node"];
  const tsconfig = {
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      types,
    },
    include: ["src/**/*.ts", "scripts/**/*.ts"],
  };
  return `${JSON.stringify(tsconfig, null, 2)}\n`;
}
