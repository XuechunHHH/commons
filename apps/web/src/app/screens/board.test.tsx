// @vitest-environment happy-dom
// L1 component tests of the multi-source views (LLD-11): the board groups
// Commons tasks, GitHub items, and Notion rows by column; its filters live in
// the address; only a Commons task moves, by drag or from its menu with the
// keyboard, and a move writes one TaskStatusChanged; the item panel shows what
// the memory knows; the milestones show progress in words; and Home lists
// what came in from the sources.

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BoardCardView, BoardView, Method, Params, Result } from "../../shared/protocol";
import { SAMPLE_ID } from "../../shared/sample";
import { failingClient, loadingClient, renderWith, serviceClient } from "../../test/render";
import { startTestService } from "../../worker/test-support";
import type { Client } from "../client";
import { boardHref, boardQuery, links } from "../router";
import { COLUMN_LABELS } from "../ui/format";
import { Board, BoardScreen, COLUMN_PAGE, Milestones } from "./Board";
import { Home } from "./Home";

/** The sample's time in the worker tests: Dec 10 2026, 10 PM UTC, its launch day. */
const SAMPLE_NOW = Date.UTC(2026, 11, 10, 22, 0);

async function sampleBoard() {
  const { service } = await startTestService();
  const calls: string[] = [];
  const inner = serviceClient(service);
  const client: Client & { emit: typeof inner.emit } = {
    ...inner,
    call: <M extends Method>(method: M, params: Params<M>): Promise<Result<M>> => {
      calls.push(method);
      return inner.call(method, params);
    },
  };
  const view = await service.handle("board", { project: SAMPLE_ID, now: SAMPLE_NOW });
  return { service, client, calls, view };
}

function column(name: string) {
  return screen.getByRole("region", { name });
}

function cardOf(title: string, origin: string) {
  return screen
    .getAllByRole("link", { name: title })
    .map((link) => link.closest("li") as HTMLElement)
    .find((card) => within(card).queryByText(new RegExp(`^${origin} `)) !== null) as HTMLElement;
}

beforeEach(() => {
  window.location.hash = links.board(SAMPLE_ID);
});

afterEach(() => {
  window.location.hash = "";
});

describe("the board", () => {
  it("shows a loading state, and the worker's error", async () => {
    const { unmount } = renderWith(loadingClient, <Board project={SAMPLE_ID} />);
    expect(screen.getAllByRole("status").length).toBeGreaterThan(0);
    unmount();
    renderWith(failingClient, <Board project={SAMPLE_ID} />);
    expect((await screen.findByRole("alert")).textContent).toContain("Another window holds");
  });

  it("groups the sample's tasks, GitHub items, and Notion rows into their columns", async () => {
    const { client, view } = await sampleBoard();
    renderWith(client, <Board project={SAMPLE_ID} />);
    await screen.findByRole("region", { name: "To do" });
    expect(new Set(view.cards.map((card) => card.origin))).toEqual(
      new Set(["commons", "github", "notion"]),
    );
    for (const card of view.cards.filter((c) => c.column !== "closed")) {
      const region = column(COLUMN_LABELS[card.column]);
      expect(within(region).getAllByRole("link", { name: card.title }).length).toBeGreaterThan(0);
    }
    // Each card says where it comes from in words, not by color.
    expect(within(column("Done")).getAllByText("Notion row").length).toBeGreaterThan(0);
    expect(within(column("Done")).getByText("GitHub issue #9")).toBeTruthy();
    expect(within(column("To do")).getAllByText("Commons task").length).toBeGreaterThan(0);
    // A task linked to an imported item is one card with both chips.
    const alerts = screen.getAllByRole("link", {
      name: "Alert when a webhook event fails 6 times",
    });
    expect(alerts).toHaveLength(1);
    const alert = alerts[0]?.closest("li") as HTMLElement;
    expect(within(alert).getByText("Commons task")).toBeTruthy();
    expect(within(alert).getByText("GitHub issue #15")).toBeTruthy();
    // The task is done and the issue is still open, so the card says so.
    expect(within(alert).getByText("Open on GitHub")).toBeTruthy();
    expect(
      view.cards.filter((card) => card.title === "Tell finance about Stripe invoice PDFs"),
    ).toHaveLength(1);
    // A task linked to a PR is one card too: the closed PDF PR is on the done task.
    const pdf = cardOf("Render invoice PDFs", "Commons");
    expect(within(pdf).getByText("GitHub PR #10")).toBeTruthy();
    expect(within(column("Closed")).queryByRole("link")).toBeNull();
  });

  it("filters by source and label, and keeps the filters in the address", async () => {
    const { client, view } = await sampleBoard();
    renderWith(client, <Board project={SAMPLE_ID} />);
    await userEvent.selectOptions(await screen.findByLabelText("Source"), "notion");
    await waitFor(() => expect(boardQuery(window.location.hash).source).toBe("notion"));
    const notion = view.cards.filter(
      (card) => card.origin === "notion" || card.linked?.origin === "notion",
    );
    expect(
      screen.getByText(
        `${notion.length} cards of ${view.cards.length}, from Commons, GitHub, and Notion`,
      ),
    ).toBeTruthy();
    expect(screen.queryByText("GitHub issue #9")).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText("Source"), "");
    await userEvent.selectOptions(screen.getByLabelText("Label"), "bug");
    await waitFor(() => expect(window.location.hash).toBe(boardHref(SAMPLE_ID, { label: "bug" })));
    const todo = column("To do");
    expect(
      within(todo).getByRole("link", { name: "Webhook handler times out on invoice.paid" }),
    ).toBeTruthy();
    expect(within(todo).queryByRole("link", { name: "Webhook retries" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(window.location.hash).toBe(links.board(SAMPLE_ID)));
  });

  it("opens with the filters an address names", async () => {
    const { client, view } = await sampleBoard();
    const invoices = view.containers.find(
      (container) => container.title === "Invoices v1" && container.origin === "github",
    );
    window.location.hash = boardHref(SAMPLE_ID, {
      in: invoices?.id ?? "",
      assignee: "Bob Okafor",
    });
    renderWith(client, <Board project={SAMPLE_ID} />);
    const expected = view.cards.filter(
      (card) =>
        (card.container === invoices?.id || card.linked?.container === invoices?.id) &&
        card.assignees.includes("Bob Okafor"),
    );
    expect(
      await screen.findByText(`${expected.length} cards of ${view.cards.length}`, { exact: false }),
    ).toBeTruthy();
    expect(expected.length).toBeGreaterThan(0);
    expect((screen.getByLabelText("Assignee") as HTMLSelectElement).value).toBe("Bob Okafor");
  });

  it("gives an imported card no move, only a link to change it on GitHub", async () => {
    const { client, view } = await sampleBoard();
    renderWith(client, <Board project={SAMPLE_ID} />);
    await screen.findByRole("region", { name: "To do" });
    const issue = view.cards.find((card) => card.number === "#9") as BoardCardView;
    const card = cardOf(issue.title, "GitHub");
    expect(card.getAttribute("draggable")).not.toBe("true");
    await userEvent.click(within(card).getByRole("button", { name: `Actions for ${issue.title}` }));
    const change = within(card).getByRole("link", { name: "Change it on GitHub" });
    expect(change.getAttribute("href")).toBe(issue.url);
    expect(change.getAttribute("rel")).toBe("noopener noreferrer");
    expect(within(card).queryByRole("button", { name: /^Move to/ })).toBeNull();
    const row = cardOf("Tell finance about Stripe invoice PDFs", "Notion");
    await userEvent.click(within(row).getByRole("button", { name: /^Actions for/ }));
    expect(within(row).getByRole("link", { name: "Change it on Notion" })).toBeTruthy();
  });

  it("moves a Commons task from its menu with the keyboard, writing one TaskStatusChanged", async () => {
    const { client, calls, service } = await sampleBoard();
    renderWith(client, <Board project={SAMPLE_ID} />);
    await screen.findByRole("region", { name: "To do" });
    const before = (await service.handle("header", { project: SAMPLE_ID })).eventCount;
    const card = cardOf("Webhook retries", "Commons");
    expect(card.getAttribute("draggable")).toBe("true");
    const user = userEvent.setup();
    within(card).getByRole("button", { name: "Actions for Webhook retries" }).focus();
    await user.keyboard("{Enter}");
    // The menu puts focus on its first move, so Tab and Enter reach every one.
    expect(document.activeElement?.textContent).toBe("Move to In progress");
    await user.keyboard("{Tab}");
    expect(document.activeElement?.textContent).toBe("Move to Done");
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(within(column("Done")).getByRole("link", { name: "Webhook retries" })).toBeTruthy(),
    );
    expect(screen.getByRole("status").textContent).toBe("Moved Webhook retries to Done.");
    // Focus follows the card to its new column, so the keyboard user keeps their place.
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("aria-label")).toBe(
        "Actions for Webhook retries",
      ),
    );
    expect(
      within(column("Done")).getByRole("button", { name: "Actions for Webhook retries" }),
    ).toBe(document.activeElement);
    expect(calls.filter((method) => method === "setTaskStatus")).toHaveLength(1);
    expect((await service.handle("header", { project: SAMPLE_ID })).eventCount).toBe(before + 1);
    const tasks = await service.handle("tasks", { project: SAMPLE_ID, now: SAMPLE_NOW });
    expect(tasks.find((task) => task.title === "Webhook retries")?.status).toBe("done");
  });

  it("closes a card's menu on Escape and puts focus back on its button", async () => {
    const { client } = await sampleBoard();
    renderWith(client, <Board project={SAMPLE_ID} />);
    await screen.findByRole("region", { name: "To do" });
    const card = cardOf("Webhook retries", "Commons");
    const button = within(card).getByRole("button", { name: "Actions for Webhook retries" });
    await userEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    await userEvent.keyboard("{Escape}");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button);
  });

  it("moves a Commons task by drag, and an imported card refuses to drag", async () => {
    const { client, calls } = await sampleBoard();
    renderWith(client, <Board project={SAMPLE_ID} />);
    await screen.findByRole("region", { name: "To do" });
    const dataTransfer = { setData: () => undefined, effectAllowed: "", dropEffect: "" };
    const card = cardOf("Webhook retries", "Commons");
    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.dragOver(column("In progress"), { dataTransfer });
    fireEvent.drop(column("In progress"), { dataTransfer });
    await waitFor(() =>
      expect(
        within(column("In progress")).getByRole("link", { name: "Webhook retries" }),
      ).toBeTruthy(),
    );
    expect(calls.filter((method) => method === "setTaskStatus")).toHaveLength(1);
    // A GitHub card starts no drag, so a drop moves nothing.
    const issue = cardOf("Webhook handler times out on invoice.paid", "GitHub");
    fireEvent.dragStart(issue, { dataTransfer });
    fireEvent.drop(column("Done"), { dataTransfer });
    expect(calls.filter((method) => method === "setTaskStatus")).toHaveLength(1);
  });

  it(`shows ${COLUMN_PAGE} cards in a column, then Show more`, async () => {
    const card = (index: number): BoardCardView => ({
      id: `card-${index}`,
      origin: "github",
      type: "issue",
      title: `Issue ${index}`,
      column: "todo",
      state: "open",
      url: `https://github.com/example-org/billing/issues/${index}`,
      number: `#${index}`,
      container: null,
      labels: [],
      assignees: [],
      claims: [],
      decisions: 0,
      facts: 0,
      status: null,
      linked: null,
      proposed: false,
    });
    const view: BoardView = {
      cards: Array.from({ length: COLUMN_PAGE + 50 }, (_, index) => card(index)),
      containers: [],
    };
    renderWith(loadingClient, <BoardScreen project={SAMPLE_ID} view={view} />);
    const todo = column("To do");
    expect(within(todo).getAllByRole("link")).toHaveLength(COLUMN_PAGE);
    await userEvent.click(within(todo).getByRole("button", { name: "Show more (50 left)" }));
    expect(within(todo).getAllByRole("link")).toHaveLength(COLUMN_PAGE + 50);
    // Closed is folded until asked for.
    cleanup();
    renderWith(
      loadingClient,
      <BoardScreen
        project={SAMPLE_ID}
        view={{ cards: [{ ...card(0), column: "closed", state: "closed" }], containers: [] }}
      />,
    );
    const closed = column("Closed");
    expect(within(closed).queryByRole("link")).toBeNull();
    await userEvent.click(within(closed).getByRole("button", { name: "Show 1 closed item" }));
    expect(within(closed).getByRole("link", { name: "Issue 0" })).toBeTruthy();
  });

  it("is empty calmly in a project with nothing on it", async () => {
    const { service } = await startTestService();
    const { id } = await service.handle("createProject", { name: "Empty", goal: "", template: "" });
    window.location.hash = links.board(id);
    renderWith(serviceClient(service), <Board project={id} />);
    expect(await screen.findByText("Nothing on the board yet")).toBeTruthy();
  });
});

describe("the item panel", () => {
  it("shows a GitHub issue's excerpt, its page, its decision, and its links both ways", async () => {
    const { client, view } = await sampleBoard();
    const issue = view.cards.find((card) => card.number === "#9") as BoardCardView;
    window.location.hash = boardHref(SAMPLE_ID, { label: "finance", item: issue.id });
    renderWith(client, <Board project={SAMPLE_ID} />);
    const panel = await screen.findByRole("dialog", { name: issue.title });
    await within(panel).findByRole("heading", { name: "What the memory knows" });
    expect(within(panel).getByText("GitHub issue #9")).toBeTruthy();
    expect(
      within(panel)
        .getByRole("link", { name: /^Change it on GitHub/ })
        .getAttribute("href"),
    ).toBe(issue.url);
    // The memory comes straight after the body.
    const memory = within(panel)
      .getByRole("heading", { name: "What the memory knows" })
      .closest("section");
    expect(memory?.previousElementSibling?.textContent).toContain(
      "the PDF must show the VAT number",
    );
    const decisions = within(panel).getByRole("region", { name: "Decisions based on it" });
    const stripe = within(decisions).getByRole("link", {
      name: "Use Stripe invoices, not our own PDFs",
    });
    expect(stripe.getAttribute("href")).toMatch(/^#\/p\/.+\/d\/[0-9a-f]{64}$/);
    const referredBy = within(panel).getByRole("region", { name: "Referred to by" });
    expect(
      within(referredBy).getByRole("link", { name: "Render invoice PDFs with headless Chromium" }),
    ).toBeTruthy();
    expect(
      within(referredBy).getByRole("link", { name: "Use Stripe invoices instead of our own PDFs" }),
    ).toBeTruthy();
    // Closing takes the item out of the address and keeps the filters.
    await userEvent.click(within(panel).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(boardQuery(window.location.hash).item).toBeNull());
    expect(boardQuery(window.location.hash).label).toBe("finance");
  });

  it("shows a task linked to an issue as one item, with the issue's page and people", async () => {
    const { client, view } = await sampleBoard();
    const task = view.cards.find(
      (card) => card.title === "Alert when a webhook event fails 6 times",
    ) as BoardCardView;
    expect(task.origin).toBe("commons");
    expect(task.linked?.number).toBe("#15");
    expect(task.labels).toEqual(["webhooks"]);
    // A GitHub login shows as the member's name.
    const stripe = view.cards.find((card) => card.linked?.number === "#12");
    expect(stripe?.assignees).toEqual(["Bob Okafor"]);
    expect(view.cards.some((card) => card.assignees.includes("bob"))).toBe(false);
    window.location.hash = boardHref(SAMPLE_ID, { item: task.id });
    renderWith(client, <Board project={SAMPLE_ID} />);
    const panel = await screen.findByRole("dialog", { name: task.title });
    await within(panel).findByRole("heading", { name: "What the memory knows" });
    expect(within(panel).getByText("Commons task")).toBeTruthy();
    expect(within(panel).getByText("GitHub issue #15")).toBeTruthy();
    const change = within(panel).getByRole("link", { name: /^Change it on GitHub/ });
    expect(change.getAttribute("href")).toBe(task.linked?.url);
    expect(change.getAttribute("target")).toBe("_blank");
    expect(within(panel).getByText("webhooks")).toBeTruthy();
    expect(within(panel).getByLabelText(`Status of ${task.title}`)).toBeTruthy();
  });

  it("shows a Commons task's facts, decisions, and actions", async () => {
    const { client, view } = await sampleBoard();
    const task = view.cards.find((card) => card.title === "Render invoice PDFs") as BoardCardView;
    window.location.hash = boardHref(SAMPLE_ID, { item: task.id });
    renderWith(client, <Board project={SAMPLE_ID} />);
    const panel = await screen.findByRole("dialog", { name: task.title });
    await within(panel).findByRole("heading", { name: "What the memory knows" });
    expect(within(panel).getByText("Commons task")).toBeTruthy();
    expect(within(panel).getByLabelText("Status of Render invoice PDFs")).toBeTruthy();
    expect(within(panel).getByRole("region", { name: "Decisions based on it" })).toBeTruthy();
    expect(
      within(
        within(panel).getByRole("region", { name: "Facts learned while doing it" }),
      ).getAllByRole("listitem").length,
    ).toBeGreaterThanOrEqual(1);
    // It is linked to its PR, so the panel offers to change that on GitHub.
    expect(within(panel).getByRole("link", { name: /^Change it on GitHub/ })).toBeTruthy();
  });

  it("offers a task in a closed work item the Work screen's Move to, not Claim", async () => {
    const { client, service, view } = await sampleBoard();
    // The sample's one work item, closed with its open tasks left in it, and
    // a new one they can move to.
    const [workItem] = await service.handle("workItems", { project: SAMPLE_ID, now: SAMPLE_NOW });
    await service.handle("openWorkItem", {
      project: SAMPLE_ID,
      title: "After launch",
      goal: "",
      sections: [],
    });
    await service.handle("closeWorkItem", {
      project: SAMPLE_ID,
      workItem: workItem?.id as string,
      moves: [],
    });
    const task = view.cards.find((card) => card.title === "Webhook retries") as BoardCardView;
    window.location.hash = boardHref(SAMPLE_ID, { item: task.id });
    renderWith(client, <Board project={SAMPLE_ID} />);
    const panel = await screen.findByRole("dialog", { name: task.title });
    expect(await within(panel).findByLabelText("Move Webhook retries to")).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: /^Claim / })).toBeNull();
  });

  it("says when the item isn't in the project", async () => {
    const { client } = await sampleBoard();
    window.location.hash = boardHref(SAMPLE_ID, { item: "0".repeat(64) });
    renderWith(client, <Board project={SAMPLE_ID} />);
    const panel = await screen.findByRole("dialog", { name: "This item couldn't be opened" });
    expect(within(panel).getByRole("alert").textContent).toContain("isn't in this project");
  });
});

describe("the milestones", () => {
  it("shows each milestone and work item with its progress in words", async () => {
    const { client } = await sampleBoard();
    renderWith(client, <Milestones project={SAMPLE_ID} />);
    const title = await screen.findByRole("heading", { name: "Invoices v1" });
    const row = title.closest("li") as HTMLElement;
    expect(within(row).getByText("GitHub milestone")).toBeTruthy();
    expect(within(row).getByText("Due Dec 10")).toBeTruthy();
    expect(within(row).getByText("4 of 8 done, 50%")).toBeTruthy();
    expect(within(row).getByRole("link", { name: "See it on the board" })).toBeTruthy();
    const work = (await screen.findByRole("heading", { name: "Launch invoices" })).closest(
      "li",
    ) as HTMLElement;
    expect(within(work).getByText("Commons work item")).toBeTruthy();
    expect(within(work).getByText("No due date")).toBeTruthy();
    expect(within(work).getByText("3 of 7 done, 43%")).toBeTruthy();
  });

  it("is empty calmly in a project with no milestones or work items", async () => {
    const { service } = await startTestService();
    const { id } = await service.handle("createProject", { name: "Empty", goal: "", template: "" });
    renderWith(serviceClient(service), <Milestones project={id} />);
    expect(await screen.findByText("No milestones yet")).toBeTruthy();
  });
});

describe("Home's From your sources", () => {
  it("lists only what reached the memory since the last visit, once there is one", async () => {
    const { service, client } = await sampleBoard();
    const before = await service.handle("overview", { now: SAMPLE_NOW });
    const newest = before.fromSources[0]?.item;
    const second = before.fromSources[1]?.item;
    expect(newest !== undefined && second !== undefined && newest.at > second.at).toBe(true);
    // A visit between the two newest items leaves only the newest as new.
    await service.handle("visit", { project: SAMPLE_ID, now: (second?.at ?? 0) + 1 });
    renderWith(client, <Home />);
    const strip = await screen.findByRole("region", { name: "From your sources" });
    expect(within(strip).getByText("New since your last visit")).toBeTruthy();
    expect(
      within(strip)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual([newest?.title]);
    // A visit after everything falls back to the latest items, and says so.
    await service.handle("visit", { project: SAMPLE_ID, now: (newest?.at ?? 0) + 1 });
    const after = await service.handle("overview", { now: SAMPLE_NOW });
    expect(after.sourcesWindow).toBe("recent");
    expect(after.fromSources).toEqual(before.fromSources);
  });

  it("lists the latest imported items, each opening its card on the board", async () => {
    const { client } = await sampleBoard();
    renderWith(client, <Home />);
    const strip = await screen.findByRole("region", { name: "From your sources" });
    expect(within(strip).getByText("The latest")).toBeTruthy();
    const link = within(strip).getByRole("link", {
      name: "Create Stripe invoice items from usage",
    });
    expect(boardQuery(link.getAttribute("href") ?? "").item).toMatch(/^[0-9a-f]{64}$/);
    expect(within(strip).getByText("GitHub PR #12")).toBeTruthy();
  });
});
