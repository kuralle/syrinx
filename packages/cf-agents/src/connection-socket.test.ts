import { describe, it, expect, vi } from "vitest";
import { connectionManagedSocket } from "./connection-socket.js";

function open(initialReadyState = 1) {
  const sent: Array<string | ArrayBuffer | ArrayBufferView> = [];
  let readyState = initialReadyState;
  const connection = {
    id: "c1",
    get readyState() {
      return readyState;
    },
    send(data: string | ArrayBuffer | ArrayBufferView) {
      sent.push(data);
    },
    close: vi.fn((_code?: number, _reason?: string) => {
      readyState = 3;
    }),
  };
  return { ...connectionManagedSocket(connection), connection, sent };
}

describe("connectionManagedSocket", () => {
  it("forwards send() to the connection and reflects readyState via isOpen", () => {
    const { socket, sent } = open();
    expect(socket.isOpen).toBe(true);
    socket.send("hello");
    socket.send(new Uint8Array([1, 2, 3]));
    expect(sent).toEqual(["hello", new Uint8Array([1, 2, 3])]);
  });

  it("isOpen is false when the connection is not OPEN", () => {
    expect(open(0).socket.isOpen).toBe(false);
  });

  it("controller.message pumps string frames as text and ArrayBuffer as binary", () => {
    const { socket, controller } = open();
    const received: Array<{ data: unknown; isBinary: boolean }> = [];
    socket.onMessage((data, isBinary) => received.push({ data, isBinary }));

    controller.message("a-json-frame");
    controller.message(new Uint8Array([9, 8, 7]).buffer);

    expect(received).toEqual([
      { data: "a-json-frame", isBinary: false },
      { data: new Uint8Array([9, 8, 7]), isBinary: true },
    ]);
  });

  it("controller.close and controller.error fan out to registered handlers", () => {
    const { socket, controller } = open();
    const onClose = vi.fn();
    const onError = vi.fn();
    socket.onClose(onClose);
    socket.onError(onError);

    controller.close(1011, "boom");
    controller.error(new Error("network"));

    expect(onClose).toHaveBeenCalledWith(1011, "boom");
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "network" }));
  });

  it("dispose() closes the connection and fires the close handlers (so edge teardown runs) at most once", () => {
    const { socket, controller, connection } = open();
    const onClose = vi.fn();
    socket.onClose(onClose);

    socket.dispose();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(connection.close).toHaveBeenCalled();
    expect(socket.isOpen).toBe(false);

    controller.close(1000, "later");
    controller.close(1000, "again");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("tells the client why the connection was closed", () => {
    const { socket, connection } = open();
    const onClose = vi.fn();
    socket.onClose(onClose);
    socket.close?.(1000, "voice session ended");
    expect(connection.close).toHaveBeenCalledExactlyOnceWith(1000, "voice session ended");
    expect(onClose).toHaveBeenCalledExactlyOnceWith(1000, "voice session ended");
  });

  it("onOpen fires on the next microtask when already open", async () => {
    const { socket } = open();
    const onOpen = vi.fn();
    socket.onOpen(onOpen);
    expect(onOpen).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(onOpen).toHaveBeenCalledOnce();
  });
});
