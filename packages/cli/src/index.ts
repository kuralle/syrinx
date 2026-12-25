import { main } from "./cli.js";
import { CliError, EXIT_CODES } from "./exit-codes.js";

function fail(err: unknown): number {
  if (err instanceof CliError) {
    console.error(err.message);
    return err.exitCode;
  }
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  return EXIT_CODES.INTERNAL;
}

process.on("unhandledRejection", (reason) => {
  process.exitCode = fail(reason);
});

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    process.exitCode = fail(err);
  });
