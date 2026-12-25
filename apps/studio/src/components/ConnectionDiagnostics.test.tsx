import { render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import { expectText } from "@/test/test-helpers";

import { ConnectionDiagnostics } from "./ConnectionDiagnostics";

type Props = ComponentProps<typeof ConnectionDiagnostics>;
type Failure = NonNullable<Props["failure"]>;

const DECLARED = [
  { worker: "syrinx-voice-server-workers", className: "VoiceConversation" },
  { worker: "syrinx-cf-agent-voice-example", className: "RealtimeVoiceAgent" },
] as const;

const show = (props: Props = {}) => render(<ConnectionDiagnostics declaredDurableObjects={DECLARED} {...props} />);

const showFailure = (failure: Partial<Failure> & Pick<Failure, "kind">, props: Props = {}) =>
  show({ failure: { wsUrl: "ws://127.0.0.1:4173/ws", ...failure }, ...props });

const expectAbsent = (testId: string) => expect(screen.queryByTestId(testId)).not.toBeInTheDocument();

describe("ConnectionDiagnostics", () => {
  it("shows nothing at all while the session is healthy", () => {
    expect(show().container).toBeEmptyDOMElement();
  });

  it("distinguishes nothing-listening from the other failures, and says what to do", () => {
    showFailure({ kind: "refused", retryingAttempt: 1 });
    expectText("connection-failure-headline", /nothing is listening/i);
    expectText("connection-failure-next", /start the backend/i);
    expectText("connection-failure-target", /ws:\/\/127\.0\.0\.1:4173\/ws/, /still retrying/i);
    expectAbsent("agent-route-hint");
  });

  it("teaches the route shape and names the classes wrangler.jsonc declares", () => {
    showFailure({ kind: "upgrade-rejected", wsUrl: "wss://worker.test/ws" });
    expectText("connection-failure-headline", /not on that path/i);
    expectText("agent-route-hint", "/agents/<class-name-kebab>/<id>");
    const candidates = screen.getAllByTestId("agent-route-candidate");
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toHaveTextContent("/agents/voice-conversation/default");
    expect(candidates[0]).toHaveTextContent("VoiceConversation in syrinx-voice-server-workers");
    expect(candidates[1]).toHaveTextContent("/agents/realtime-voice-agent/default");
  });

  it("offers the derived route as one click on the actual host", () => {
    const onUseUrl = vi.fn();
    showFailure({ kind: "upgrade-rejected", wsUrl: "wss://worker.test/ws" }, { onUseUrl });
    screen.getAllByRole("button", { name: /use this path/i })[0]?.click();
    expect(onUseUrl).toHaveBeenCalledWith("wss://worker.test/agents/voice-conversation/default");
  });

  it("teaches the shape without inventing a class when no config was readable", () => {
    showFailure({ kind: "upgrade-rejected" }, { declaredDurableObjects: [] });
    expectText("agent-route-hint", "/agents/<class-name-kebab>/<id>");
    expectText("agent-route-unknown", /no class to name here/i);
    expectAbsent("agent-route-candidates");
  });

  it("distinguishes an agent that failed to start, and shows what the server said", () => {
    showFailure({
      kind: "agent-init-failed",
      closeCode: 1011,
      closeReason: "session failed",
      serverError: { component: "session", category: "initialization", message: "DEEPGRAM_API_KEY is not set" },
    });
    expectText("connection-failure-headline", /accepted, then the agent failed to start/i);
    expectText("connection-failure-server-error", "DEEPGRAM_API_KEY is not set", "session · initialization");
    expectText("connection-failure-raw", "close 1011");
    expectAbsent("agent-route-hint");
  });

  it("says it could not tell, instead of picking the likeliest and sounding sure", () => {
    showFailure({ kind: "unclassified" });
    expectText("connection-failure-headline", /did not say why/i);
    expect(screen.getByTestId("agent-route-hint")).toBeInTheDocument();
  });

  it("renders no two failures the same way", () => {
    const kinds = ["refused", "upgrade-rejected", "agent-init-failed", "unclassified"] as const;
    for (const kind of kinds) showFailure({ kind });
    const headlines = screen.getAllByTestId("connection-failure-headline").map((element) => element.textContent);
    expect(new Set(headlines).size).toBe(4);
    for (const headline of headlines) expect(headline?.split(" ").length).toBeGreaterThan(3);
  });

  it("counts down the resume window after a dropped session", () => {
    show({ resumeWindowMs: 60_000, disconnectedAtMs: Date.now() - 20_000 });
    expectText("connection-failure-headline", /session dropped/i);
    expectText("resume-window-open", /picks this session back up/i);
    expectAbsent("resume-window-elapsed");
  });

  it("says explicitly when the resume window has elapsed", () => {
    show({ resumeWindowMs: 60_000, disconnectedAtMs: Date.now() - 90_000 });
    expectText("resume-window-elapsed", /has elapsed/i, /starts a new session/i);
    expectAbsent("resume-window-open");
  });

  it("claims no resume window when the server never sent one", () => {
    show({ disconnectedAtMs: Date.now() - 1_000 });
    expectAbsent("resume-window-open");
    expectAbsent("resume-window-elapsed");
  });

  it("has the workspace's declared classes compiled in, with no prop supplied", () => {
    render(<ConnectionDiagnostics failure={{ kind: "upgrade-rejected", wsUrl: "ws://127.0.0.1:4173/ws" }} />);
    expect(screen.getByTestId("agent-route-hint")).toBeInTheDocument();
    expect(__SYRINX_DECLARED_DURABLE_OBJECTS__).toBeInstanceOf(Array);
  });
});
