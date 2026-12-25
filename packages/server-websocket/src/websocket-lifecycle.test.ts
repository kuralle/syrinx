import { afterEach, describe, expect, it, vi } from "vitest";
import { installGracefulShutdown, type GracefulClosable } from "./websocket-lifecycle.js";

describe("installGracefulShutdown", () => {
  afterEach(() => {
    process.removeAllListeners("SIGTERM");
    process.removeAllListeners("SIGINT");
  });

  it("drains the server gracefully on a termination signal", async () => {
    const close = vi.fn<GracefulClosable["close"]>(async () => undefined);
    const onClosed = vi.fn();
    installGracefulShutdown({ close }, { drainDeadlineMs: 7000, onClosed });
    process.emit("SIGTERM");
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledTimes(1));
    expect(close.mock.calls).toEqual([[{ graceful: true, drainDeadlineMs: 7000 }]]);
  });

  it("is idempotent — a second signal during shutdown does not double-close", async () => {
    const close = vi.fn(async () => undefined);
    installGracefulShutdown({ close }, { signals: ["SIGTERM"] });
    process.emit("SIGTERM");
    process.emit("SIGTERM");
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  });

  it("the disposer removes the signal handler", async () => {
    const close = vi.fn(async () => undefined);
    installGracefulShutdown({ close }, { signals: ["SIGINT"] })();
    process.emit("SIGINT");
    await new Promise((r) => setTimeout(r, 10));
    expect(close).not.toHaveBeenCalled();
  });
});
