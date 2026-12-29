import { buildSessionRecord } from "@kuralle-syrinx/browser-client/record";
import { screen } from "@testing-library/react";
import { expect, vi } from "vitest";

type RecordArgs = Parameters<typeof buildSessionRecord>;

export const recordFrom = (messages: readonly unknown[], config?: RecordArgs[1], limits?: RecordArgs[2]) =>
  buildSessionRecord(messages.map((message, atMs) => ({ message: message as never, atMs })), config, limits);

export function expectText(testId: string, ...texts: readonly (string | RegExp)[]): void {
  const element = screen.getByTestId(testId);
  for (const text of texts) expect(element).toHaveTextContent(text);
}

export class FakeAudioContext {
  createGain() {
    return { gain: { cancelScheduledValues() {}, setValueAtTime() {}, setTargetAtTime() {} }, connect() {} };
  }
  sampleRate = 48000;
  destination = {};
  resume = vi.fn(async () => undefined);
  close = vi.fn(async () => undefined);
  createMediaStreamSource = () => ({ connect: () => undefined, disconnect: () => undefined });
  createAnalyser = () => ({ fftSize: 0, connect: () => undefined, disconnect: () => undefined });
}
