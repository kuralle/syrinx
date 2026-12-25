import { expect, it } from "vitest";
import { PipelineBusImpl, Route, asExchangeId, asTurnId, userTurnCommitted } from "@kuralle-syrinx/core";
import { onUserTurnEnd } from "./user-turn-end.js";
import { pushPacket } from "@kuralle-syrinx/core/testing";

it("reports each user turn once whether endpointing, the front model, or both ended it", async () => {
  const bus = new PipelineBusImpl();
  const turns: string[] = [];
  onUserTurnEnd(bus, (turn) => turns.push(`${turn.contextId}:${turn.text}`));
  const started = bus.start();
  const commit = (contextId: string, exchange: string, text: string) =>
    bus.push(Route.Main, userTurnCommitted(contextId, 1, asTurnId(exchange), asExchangeId(exchange), text));

  const endpoint = (contextId: string, text: string) =>
    pushPacket(bus, "eos.turn_complete", contextId, { text, transcripts: [] }, 1);

  endpoint("typed", "typed text");
  commit("typed", "x1", "typed text");
  commit("native-1", "x2", "");
  commit("native-1", "x2", "late transcript");
  commit("native-2", "x3", "next");
  endpoint("cascade", "one");
  endpoint("cascade", "two");
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(turns).toEqual(["typed:typed text", "native-1:", "native-2:next", "cascade:one", "cascade:two"]);
  bus.stop();
  await started;
});
