// @vitest-environment happy-dom
// L1 component tests: each screen's loading, error, empty, and full states,
// against a real service on in-memory Relate stores.

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { SAMPLE_ID } from "../../shared/sample";
import { failingClient, loadingClient, renderWith, serviceClient } from "../../test/render";
import { emptyRegistry, memoryRegistry } from "../../worker/registry";
import { startTestService } from "../../worker/test-support";
import { connectDaemon, heldLiveSession, LiveError } from "../agent/live";
import {
  digestOf,
  EMPTY_SESSION,
  EXAMPLE_SCRIPT,
  reduceSession,
  type SessionSource,
  type SessionState,
  type SessionUpdate,
} from "../agent/session";
import { assistantSession, forgetAssistantSessions } from "../assistant/source";
import { forgetJoinLink, heldJoinLink, takeJoinLinkFromAddress } from "../joinLink";
import { SAMPLE_STATUS } from "../Shell";
import { Agent, SessionView } from "./Agent";
import { Brief } from "./Brief";
import { Decision, Decisions } from "./Decisions";
import { Home } from "./Home";
import { Join } from "./Join";
import { ProjectLayout } from "./ProjectLayout";
import { Settings } from "./Settings";
import { Time } from "./Time";
import { Work } from "./Work";

async function sample() {
  const { service } = await startTestService();
  return serviceClient(service);
}

async function emptyProject() {
  const { service } = await startTestService();
  const { id } = await service.handle("createProject", { name: "Empty", goal: "", template: "" });
  return { client: serviceClient(service), id };
}

// Each screen, and the title its empty state shows.
const SCREENS = [
  { name: "Brief", ui: (p: string) => <Brief project={p} />, empty: "Nothing has changed yet" },
  { name: "Work", ui: (p: string) => <Work project={p} />, empty: "No work items yet" },
  { name: "Decisions", ui: (p: string) => <Decisions project={p} />, empty: "No decisions yet" },
  { name: "Time", ui: (p: string) => <Time project={p} />, empty: "Decisions then" },
  { name: "Settings", ui: (p: string) => <Settings project={p} />, empty: "Members and invites" },
] as const;

describe.each(SCREENS)("$name", ({ ui, empty }) => {
  it("shows a loading state, never a blank screen", () => {
    renderWith(loadingClient, ui(SAMPLE_ID));
    expect(screen.getAllByRole("status").length).toBeGreaterThan(0);
  });

  it("shows the worker's error, never a skeleton that waits forever", async () => {
    renderWith(failingClient, ui(SAMPLE_ID));
    expect((await screen.findAllByRole("alert"))[0]?.textContent).toContain("Another window holds");
  });

  it("shows an empty project calmly", async () => {
    const { client, id } = await emptyProject();
    const { container } = renderWith(client, ui(id));
    await waitFor(() => expect(container.querySelector("[data-loading]")).toBeNull());
    expect(await screen.findByText(empty)).toBeTruthy();
  });
});

describe("Home", () => {
  it("lists the sample project, what's blocked, and the agents", async () => {
    renderWith(await sample(), <Home />);
    expect((await screen.findAllByText("Billing rewrite")).length).toBeGreaterThan(0);
    expect(screen.getByText("Refund flow")).toBeTruthy();
    expect(screen.getByText("Delete the old cron job")).toBeTruthy();
    expect(screen.getByText("Ana Ruiz's Claude")).toBeTruthy();
  });

  it("is empty when the device has no projects", async () => {
    const registry = memoryRegistry({ ...emptyRegistry(), sampleCreated: true });
    const { service } = await startTestService({ registry });
    renderWith(serviceClient(service), <Home />);
    expect(await screen.findByText("No projects yet")).toBeTruthy();
  });

  it("shows loading and error states", async () => {
    const { unmount } = renderWith(loadingClient, <Home />);
    expect(screen.getAllByRole("status").length).toBeGreaterThan(0);
    unmount();
    renderWith(failingClient, <Home />);
    expect((await screen.findByRole("alert")).textContent).toContain("couldn't be opened");
  });
});

describe("the project frame", () => {
  it("shows the whole header on Brief, and only the name on every other tab", async () => {
    const client = await sample();
    const { unmount } = renderWith(
      client,
      <ProjectLayout project={SAMPLE_ID} tab="brief">
        <p>Brief content</p>
      </ProjectLayout>,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Billing rewrite" })).toBeTruthy();
    expect(screen.getByText("Sample project")).toBeTruthy();
    expect(screen.getByText(/Replace the legacy billing scripts/)).toBeTruthy();
    unmount();
    renderWith(
      client,
      <ProjectLayout project={SAMPLE_ID} tab="board">
        <p>Board content</p>
      </ProjectLayout>,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Billing rewrite" })).toBeTruthy();
    expect(screen.queryByText("Sample project")).toBeNull();
    expect(screen.queryByText(/Replace the legacy billing scripts/)).toBeNull();
    expect(screen.queryByText(/^\d+ events$/)).toBeNull();
  });

  it("says the sample stays in this browser, with no storage warning", async () => {
    renderWith(
      await sample(),
      <ProjectLayout project={SAMPLE_ID} tab="work">
        <p>Work content</p>
      </ProjectLayout>,
    );
    expect(await screen.findByText(SAMPLE_STATUS)).toBeTruthy();
    expect(screen.queryByText(/space runs low/)).toBeNull();
    expect(screen.queryByText("This project stays in this browser")).toBeNull();
  });
});

describe("Brief", () => {
  it("marks a decision with the accent, and a blocked task in ink with a dot", async () => {
    renderWith(await sample(), <Brief project={SAMPLE_ID} />);
    const changes = await screen.findByRole("list", { name: "Changes" });
    const labels = [...changes.querySelectorAll("li > span:first-child")];
    const decision = labels.find((label) => label.textContent === "Decision");
    const blocked = labels.find((label) => label.textContent === "Blocked");
    expect(decision?.className).toMatch(/lineLabelAccent/);
    expect(blocked?.className).toMatch(/lineLabelStrong/);
    expect(blocked?.className).not.toMatch(/lineLabelAccent/);
    expect(blocked?.querySelector("[aria-hidden='true']")).not.toBeNull();
  });

  it("shows the switch to Stripe with what it replaced, and the disagreement", async () => {
    renderWith(await sample(), <Brief project={SAMPLE_ID} />);
    const changes = await screen.findByRole("list", { name: "Changes" });
    expect(within(changes).getAllByText("Use Stripe invoices, not our own PDFs").length).toBe(1);
    expect(changes.textContent).toContain("Replaces Render invoice PDFs ourselves");
    expect(screen.getByText("Two facts disagree")).toBeTruthy();
  });

  it("answers a question with the decision chain", async () => {
    renderWith(await sample(), <Brief project={SAMPLE_ID} />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Why did we switch to Stripe invoices?" }),
    );
    const chain = await screen.findByRole("list", { name: "Decision chain" });
    expect(within(chain).getAllByRole("listitem").length).toBeGreaterThanOrEqual(3);
    expect(chain.textContent).toContain("docs.stripe.com/invoicing");
  });
});

describe("Work", () => {
  it("shows work items with their decisions and tasks", async () => {
    renderWith(await sample(), <Work project={SAMPLE_ID} />);
    expect(await screen.findByRole("heading", { name: "Invoice generation" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Mark closed" }).length).toBeGreaterThan(0);
    expect(screen.getByLabelText("Status of Refund flow")).toBeTruthy();
    expect(screen.getByText("Open tasks moved to Invoice generation.")).toBeTruthy();
    expect(
      screen.getByRole("region", { name: "Requirements of Invoice generation" }).textContent,
    ).toContain("comes as a PDF");
  });
});

describe("Decision", () => {
  it("shows what it replaced, why, and its facts with sources", async () => {
    const { service } = await startTestService();
    const decisions = await service.handle("decisions", { project: SAMPLE_ID });
    const stripe = decisions.find((d) => d.choice.startsWith("Use Stripe"));
    renderWith(serviceClient(service), <Decision project={SAMPLE_ID} id={stripe?.id ?? ""} />);
    expect(await screen.findByRole("heading", { name: "Replaces" })).toBeTruthy();
    expect(
      screen.getAllByText("Render invoice PDFs ourselves with headless Chromium").length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText("docs.stripe.com/invoicing").length).toBeGreaterThan(0);
  });

  it("says when the decision is not found", async () => {
    renderWith(await sample(), <Decision project={SAMPLE_ID} id={"0".repeat(64)} />);
    expect((await screen.findByRole("alert")).textContent).toContain("isn't in this project");
  });
});

describe("Time", () => {
  it("shows the project at an hour, rebuilt from the events up to then", async () => {
    renderWith(await sample(), <Time project={SAMPLE_ID} />);
    expect(await screen.findByLabelText("Show the project at")).toBeTruthy();
    expect(await screen.findByText(/rebuilt in/)).toBeTruthy();
  });
});

describe("the home page's agents", () => {
  it("shows one person's two agents sharing the sample's memory", async () => {
    renderWith(await sample(), <Home />);
    const card = await screen.findByRole("region", { name: "Two agents, one memory" });
    expect(card.textContent).toContain("Ana Ruiz's Claude");
    expect(card.textContent).toContain("Ana Ruiz's Codex");
    expect(card.textContent).not.toContain("Bob");
  });
});

describe("the recorded agent session", () => {
  it("offers to share exactly what its rows recorded", async () => {
    let state = EMPTY_SESSION;
    let digest: unknown;
    for (const step of EXAMPLE_SCRIPT) {
      if ("update" in step) {
        state = reduceSession(state, step.update);
        if (step.update.kind === "stop") {
          digest = step.update.digest;
        }
      }
    }
    expect(digest).toEqual(digestOf(state));
  });
});

describe("the session view, turn by turn", () => {
  it("hides the digest only in the turn whose share card asks, so a later error shows", () => {
    let state: SessionState = EMPTY_SESSION;
    const digest = { learned: 1, decided: 0, finished: 0 };
    for (const update of [
      { kind: "prompt", text: "First" },
      {
        kind: "permission",
        request: {
          id: "share-1",
          title: "I learned 1 thing. Share it with the project?",
          detail: "",
          neutral: true,
          share: true,
          options: [{ id: "keep", name: "Keep on this device", kind: "reject_once" }],
        },
      },
      { kind: "stop", reason: "end_turn", digest },
      { kind: "prompt", text: "Second" },
      { kind: "stop", reason: "error", error: "the connection dropped", digest },
    ] as SessionUpdate[]) {
      state = reduceSession(state, update);
    }
    renderWith(
      loadingClient,
      <SessionView
        state={state}
        running={false}
        live
        onAnswer={() => undefined}
        onStop={() => undefined}
        shareNote=""
      />,
    );
    expect(screen.getByText(/It stopped: the connection dropped/)).toBeTruthy();
  });
});

describe("the session view's rows", () => {
  it("says who refused a tool call, quietly, and how each question ended", () => {
    let state: SessionState = EMPTY_SESSION;
    const tool = (id: string, refused: "rule" | "person" | "withdrawn", note?: string) => ({
      kind: "tool_call",
      call: {
        id,
        title: `Tool ${id}`,
        kind: "edit",
        status: "failed",
        locations: [],
        content: [],
        refused,
        ...(note === undefined ? {} : { note }),
      },
    });
    const question = (id: string, title: string, neutral: boolean) => ({
      kind: "permission",
      request: {
        id,
        title,
        detail: "",
        ...(neutral ? { neutral: true } : {}),
        options: [
          { id: "ok", name: "Allow once", kind: "allow_once" },
          { id: "no", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
    for (const update of [
      tool("a", "rule", "The credential-files rule rejected: Edit .env."),
      tool("b", "person"),
      tool("c", "withdrawn"),
      question("q-rule", "Run the tests?", false),
      { kind: "answered", request: "q-rule", option: "ok", by: "rule" },
      question("q-none", "Claim it?", true),
      { kind: "answered", request: "q-none", option: "not-answered" },
      question("q-open", "Share it with the project?", true),
    ] as SessionUpdate[]) {
      state = reduceSession(state, update);
    }
    renderWith(
      loadingClient,
      <SessionView
        state={state}
        running={false}
        live
        onAnswer={() => undefined}
        onStop={() => undefined}
      />,
    );
    expect(screen.getByText("Rejected by a rule")).toBeTruthy();
    expect(screen.getByText("The credential-files rule rejected: Edit .env.")).toBeTruthy();
    expect(screen.getByText("Rejected")).toBeTruthy();
    expect(screen.getByText("Not run")).toBeTruthy();
    expect(screen.queryByText("Failed")).toBeNull();
    expect(screen.getByText("Allow once, by a rule")).toBeTruthy();
    expect(screen.getByText("Not answered")).toBeTruthy();
    // An open question waits quietly, with no primary choice.
    expect(screen.getByText("Waiting for you")).toBeTruthy();
    expect(screen.queryByText("Needs you")).toBeNull();
  });
});

describe("a permission card cut short for the page", () => {
  it("offers only refusal, and says to read it whole in the terminal", () => {
    const state = reduceSession(EMPTY_SESSION, {
      kind: "permission",
      request: {
        id: "t1",
        title: "Edit 25 files",
        detail: "a.ts\nand 5 more files",
        truncated: true,
        options: [
          { id: "ok", name: "Allow once", kind: "allow_once" },
          { id: "always", name: "Allow always", kind: "allow_always" },
          { id: "no", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
    renderWith(
      loadingClient,
      <SessionView
        state={state}
        running
        live
        onAnswer={() => undefined}
        onStop={() => undefined}
      />,
    );
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow always" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reject once" })).toBeTruthy();
    expect(screen.getByText(/longer than the page shows/)).toBeTruthy();
    expect(screen.getByText(/and 5 more files/)).toBeTruthy();
  });
});

describe("Agent, with an agent in the terminal", () => {
  afterEach(() => {
    heldLiveSession()?.close?.();
    forgetAssistantSessions();
  });

  const terminalSource = (): SessionSource => {
    let state: SessionState = EMPTY_SESSION;
    for (const update of [
      { kind: "session", agent: "claude", project: "another-project" },
      { kind: "prompt", text: "Pick an invoice vendor" },
    ] as SessionUpdate[]) {
      state = reduceSession(state, update);
    }
    return {
      label: "Live",
      live: true,
      daemon: true,
      shareNote: "",
      start: () => () => undefined,
      snapshot: () => state,
      respond: () => true,
      cancel: () => undefined,
      close: () => undefined,
    };
  };

  it("asks for the whole line, and shows why a connection failed", async () => {
    const connect = async () => {
      throw new LiveError("code", "That pairing code didn't work.");
    };
    renderWith(loadingClient, <Agent project={SAMPLE_ID} connect={connect} />);
    const field = screen.getByLabelText("Live view line");
    await userEvent.type(field, "not a line");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText(/Paste the whole line/)).toBeTruthy();
    await userEvent.clear(field);
    await userEvent.type(field, "53124 ABCD2345");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("That pairing code didn't work.")).toBeTruthy();
  });

  it("names the agent and its project, shows the prompt, and asks before the example drops it", async () => {
    const source = terminalSource();
    let closed = false;
    source.close = () => {
      closed = true;
    };
    renderWith(loadingClient, <Agent project={SAMPLE_ID} connect={async () => source} />);
    await userEvent.type(screen.getByLabelText("Live view line"), "53124 ABCD2345");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Live: Claude in your terminal.")).toBeTruthy();
    expect(screen.getByText("This session works in another project")).toBeTruthy();
    expect(screen.getByText("Pick an invoice vendor")).toBeTruthy();
    // Connected: no connect form, and a way out.
    expect(screen.queryByLabelText("Live view line")).toBeNull();
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(closed).toBe(true);
    expect(screen.getByLabelText("Live view line")).toBeTruthy();
  });

  it("links to the session's project when it is in this browser", async () => {
    const { service } = await startTestService();
    const { id } = await service.handle("createProject", {
      name: "Invoices",
      goal: "",
      template: "",
    });
    const source = terminalSource();
    const state = reduceSession(source.snapshot?.() ?? EMPTY_SESSION, {
      kind: "session",
      agent: "claude",
      project: id,
    });
    source.snapshot = () => state;
    renderWith(serviceClient(service), <Agent project={SAMPLE_ID} connect={async () => source} />);
    await userEvent.type(screen.getByLabelText("Live view line"), "53124 ABCD2345");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    const link = await screen.findByRole("link", { name: "Watch it there" });
    expect(link.getAttribute("href")).toBe(`#/p/${id}/agent`);
    expect(screen.getByText(/The agent writes to Invoices/)).toBeTruthy();
    service.stop();
  });

  it("puts a live session above the assistant, and Disconnect clears a pending confirmation", async () => {
    const source = terminalSource();
    const ended = reduceSession(source.snapshot?.() ?? EMPTY_SESSION, {
      kind: "stop",
      reason: "end_turn",
      digest: { learned: 0, decided: 0, finished: 0 },
    });
    source.snapshot = () => ended;
    renderWith(loadingClient, <Agent project={SAMPLE_ID} connect={async () => source} />);
    await userEvent.type(screen.getByLabelText("Live view line"), "53124 ABCD2345");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    const banner = await screen.findByText("Live: Claude in your terminal.");
    const assistant = screen.getByRole("heading", { name: "Built-in assistant" });
    // The session comes first in the page.
    expect(
      banner.compareDocumentPosition(assistant) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Play a recorded example" }));
    expect(screen.getByText("Disconnect from your terminal?")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(screen.queryByText("Disconnect from your terminal?")).toBeNull();
    // The example plays at once: no stale question from before Disconnect.
    await userEvent.click(screen.getByRole("button", { name: "Play a recorded example" }));
    expect(screen.queryByText("Disconnect from your terminal?")).toBeNull();
    expect(screen.getByText(/Recorded example. Not a live agent/)).toBeTruthy();
  });

  it("shows a connected terminal session again when the screen comes back", async () => {
    const sockets: { onmessage: ((event: { data: unknown }) => void) | null }[] = [];
    const connecting = connectDaemon(
      { port: 4000, code: "ABCD2345" },
      {
        socket: () => {
          const socket = {
            send: () => undefined,
            close: () => undefined,
            onopen: null as (() => void) | null,
            onmessage: null as ((event: { data: unknown }) => void) | null,
            onerror: null,
            onclose: null,
          };
          sockets.push(socket);
          return socket;
        },
      },
    );
    const send = (message: unknown) => sockets[0]?.onmessage?.({ data: JSON.stringify(message) });
    send({ type: "welcome", token: "t" });
    send({
      type: "state",
      state: { agent: "claude", project: SAMPLE_ID, log: [{ type: "prompt", text: "Still here" }] },
    });
    await connecting;
    // A stopped assistant turn on the same project doesn't hide the terminal session.
    assistantSession({
      client: {
        call: () => Promise.reject(new Error("no provider")),
        onNotice: () => () => undefined,
      } as unknown as Parameters<typeof assistantSession>[0]["client"],
      project: SAMPLE_ID,
      prompt: "Earlier",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    renderWith(loadingClient, <Agent project={SAMPLE_ID} />);
    expect(await screen.findByText("Live: Claude in your terminal.")).toBeTruthy();
    expect(screen.getByText("Still here")).toBeTruthy();
  });

  it("keeps a running assistant turn in front of a held terminal session", async () => {
    const sockets: { onmessage: ((event: { data: unknown }) => void) | null }[] = [];
    const connecting = connectDaemon(
      { port: 4000, code: "ABCD2345" },
      {
        socket: () => {
          const socket = {
            send: () => undefined,
            close: () => undefined,
            onopen: null as (() => void) | null,
            onmessage: null as ((event: { data: unknown }) => void) | null,
            onerror: null,
            onclose: null,
          };
          sockets.push(socket);
          return socket;
        },
      },
    );
    const daemon = (message: unknown) => sockets[0]?.onmessage?.({ data: JSON.stringify(message) });
    daemon({ type: "welcome", token: "t" });
    await connecting;
    // A card waits in the terminal session.
    daemon({
      type: "question",
      question: {
        id: "claim-1",
        text: "Claim the task?",
        choices: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
      },
    });
    assistantSession({
      client: {
        call: () => new Promise(() => undefined),
        onNotice: () => () => undefined,
      } as unknown as Parameters<typeof assistantSession>[0]["client"],
      project: SAMPLE_ID,
      prompt: "Still thinking",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });
    renderWith(loadingClient, <Agent project={SAMPLE_ID} />);
    expect(await screen.findByText(/Live: the built-in assistant/)).toBeTruthy();
    // The held terminal session isn't hidden: what waits there is counted, one click away.
    expect(screen.getByText("1 question waiting in your terminal")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Show it" }));
    expect(screen.getAllByText("Claim the task?").length).toBeGreaterThan(0);
    expect(screen.getByText("Live: an agent in your terminal.")).toBeTruthy();
  });

  it("asks before the recorded example replaces a live session", async () => {
    const source = terminalSource();
    let closed = false;
    source.close = () => {
      closed = true;
    };
    // A session whose turn ended, so the example button shows.
    const ended = reduceSession(source.snapshot?.() ?? EMPTY_SESSION, {
      kind: "stop",
      reason: "end_turn",
      digest: { learned: 0, decided: 0, finished: 0 },
    });
    source.snapshot = () => ended;
    renderWith(loadingClient, <Agent project={SAMPLE_ID} connect={async () => source} />);
    await userEvent.type(screen.getByLabelText("Live view line"), "53124 ABCD2345");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    await userEvent.click(await screen.findByRole("button", { name: "Play a recorded example" }));
    expect(screen.getByText("Disconnect from your terminal?")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Keep watching" }));
    expect(closed).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Play a recorded example" }));
    await userEvent.click(screen.getByRole("button", { name: "Disconnect and play the example" }));
    expect(closed).toBe(true);
    expect(screen.getByText(/Recorded example. Not a live agent/)).toBeTruthy();
  });
});

describe("Agent", () => {
  it("puts the recorded example first, as the primary action", async () => {
    renderWith(loadingClient, <Agent />);
    const play = screen.getByRole("button", { name: "Play a recorded example" });
    const terminal = screen.getByRole("heading", { name: "An agent in your terminal" });
    // The button comes before the terminal panel in the page.
    expect(play.compareDocumentPosition(terminal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(play.className).toMatch(/primary/);
  });

  it("says no agent is connected, and labels the example as recorded", async () => {
    renderWith(loadingClient, <Agent />);
    expect(screen.getByRole("heading", { name: "An agent in your terminal" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Play a recorded example" }));
    expect(screen.getByText(/Recorded example. Not a live agent/)).toBeTruthy();
  });
});

describe("Join", () => {
  const take = (hash: string) =>
    takeJoinLinkFromAddress(
      { hash, href: `http://127.0.0.1/app/${hash}`, pathname: "/app/", search: "" } as Location,
      { replaceState: () => undefined } as unknown as History,
    );

  it("keeps a running join, and announces a link that changed before it", async () => {
    take("#join=p1.s1");
    let finish: (value: { id: string }) => void = () => undefined;
    const client = {
      call: () =>
        new Promise<{ id: string }>((resolve) => {
          finish = resolve;
        }),
      onNotice: () => () => undefined,
    } as unknown as Parameters<typeof renderWith>[0];
    renderWith(client, <Join />);
    // Another page changes this tab's address before the person joins.
    take("#join=p2.s2");
    const note = await screen.findByText("This is a different invite link");
    expect(note.closest("[role=status]")).not.toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Join the project" }));
    // A third link arrives mid-join: the join keeps running with its link.
    take("#join=p3.s3");
    expect(screen.getByRole("button", { name: "Joining" })).toHaveProperty("disabled", true);
    finish({ id: "p2" });
    // The newer link stays held for the next visit to #join.
    await waitFor(() => expect(heldJoinLink()).toBe("http://127.0.0.1/app/#join=p3.s3"));
    forgetJoinLink();
  });
});

describe("Settings", () => {
  it("says the sample can't be shared, and offers pause, the relay, and export", async () => {
    renderWith(await sample(), <Settings project={SAMPLE_ID} />);
    expect(await screen.findByText("Ana Ruiz")).toBeTruthy();
    expect(screen.getByText(/This is the sample project. It stays in this browser/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Make an invite link" })).toBeNull();
    expect(screen.getByLabelText("Pause sync on this device")).toBeTruthy();
    expect(screen.getByLabelText("Relay")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Export this project" })).toBeTruthy();
  });

  it("offers an invite link on a project this device created", async () => {
    const { service } = await startTestService();
    const { id } = await service.handle("createProject", { name: "Ours", goal: "", template: "" });
    renderWith(serviceClient(service), <Settings project={id} />);
    expect(await screen.findByRole("button", { name: "Make an invite link" })).toBeTruthy();
    service.stop();
  });

  it("shows loading while the members load", () => {
    renderWith(loadingClient, <Settings project={SAMPLE_ID} />);
    expect(screen.getAllByRole("status").length).toBeGreaterThan(0);
  });
});
