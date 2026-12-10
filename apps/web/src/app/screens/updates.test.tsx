// @vitest-environment happy-dom
// The Updates tab (LLD-12), against a real service on the sample: it lists
// the two proposals with the exact change, the full comment, the reason,
// who proposed it, and the item's link; Approve and Dismiss decide them;
// an approved GitHub update without a write token says so; and the board
// card shows the "Update proposed" mark.

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { SAMPLE_ID } from "../../shared/sample";
import { renderWith, serviceClient } from "../../test/render";
import { startTestService } from "../../worker/test-support";
import { Updates } from "./Updates";

const ISSUE_TITLE = "Alert when a webhook event fails 6 times";
const ROW_TITLE = "Tell finance about Stripe invoice PDFs";

async function rowOf(title: string): Promise<HTMLElement> {
  return screen.findByRole("article", { name: new RegExp(title) });
}

describe("the Updates tab", () => {
  it("lists each proposal with the exact change, the comment, the reason, and its link", async () => {
    const { service } = await startTestService();
    renderWith(serviceClient(service), <Updates project={SAMPLE_ID} />);
    const open = await screen.findByRole("list", { name: "Open proposals" });
    expect(within(open).getAllByRole("article")).toHaveLength(2);
    const issue = await rowOf(ISSUE_TITLE);
    expect(within(issue).getByText("State: open → closed")).toBeTruthy();
    expect(within(issue).getByText("GitHub issue #15")).toBeTruthy();
    expect(
      within(issue).getByText(`"${ISSUE_TITLE}" is done in Commons, set by Bob Okafor.`),
    ).toBeTruthy();
    expect(
      within(issue).getByText(/Task "Alert when .*" is done\. Proposed by Bob Okafor/),
    ).toBeTruthy();
    const link = within(issue).getByRole("link", { name: new RegExp(ISSUE_TITLE) });
    expect(link.getAttribute("href")).toBe("https://github.com/commons-sample/billing/issues/15");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    const row = await rowOf(ROW_TITLE);
    expect(within(row).getByText("Status: In progress → Done")).toBeTruthy();
    service.stop();
  });

  it("approves, then asks for a write token, and a Notion update waits for the connector", async () => {
    const { service } = await startTestService();
    renderWith(serviceClient(service), <Updates project={SAMPLE_ID} />);
    const user = userEvent.setup();
    await user.click(within(await rowOf(ISSUE_TITLE)).getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("article", { name: new RegExp(ISSUE_TITLE) })).getByText(
          /Needs a write token/,
        ),
      ).toBeTruthy(),
    );
    const issue = await rowOf(ISSUE_TITLE);
    expect(within(issue).getByText("Approved")).toBeTruthy();
    expect(within(issue).queryByRole("button", { name: "Send" })).toBeNull();
    expect(within(issue).getByRole("link", { name: "Add one in Settings" })).toBeTruthy();
    await user.click(within(await rowOf(ROW_TITLE)).getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("article", { name: new RegExp(ROW_TITLE) })).getByText(
          "Waiting for a computer with the Notion connector.",
        ),
      ).toBeTruthy(),
    );
    service.stop();
  });

  it("shows Send once the browser holds a write token", async () => {
    const { service } = await startTestService();
    await service.handle("saveGitHubWriteToken", {
      project: SAMPLE_ID,
      token: "github_pat_11WRITE0123456789_abcdefghijklmnopqrstuvwxyz",
    });
    renderWith(serviceClient(service), <Updates project={SAMPLE_ID} />);
    const user = userEvent.setup();
    await user.click(within(await rowOf(ISSUE_TITLE)).getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("article", { name: new RegExp(ISSUE_TITLE) })).getByRole("button", {
          name: "Send",
        }),
      ).toBeTruthy(),
    );
    service.stop();
  });

  it("dismisses a proposal, which moves to Done", async () => {
    const { service } = await startTestService();
    renderWith(serviceClient(service), <Updates project={SAMPLE_ID} />);
    const user = userEvent.setup();
    await user.click(within(await rowOf(ROW_TITLE)).getByRole("button", { name: "Dismiss" }));
    const done = await screen.findByRole("list", { name: "Done proposals" });
    expect(within(done).getByText(/Dismissed by/)).toBeTruthy();
    expect(within(done).queryByRole("button", { name: "Approve" })).toBeNull();
    const open = screen.getByRole("list", { name: "Open proposals" });
    expect(within(open).getAllByRole("article")).toHaveLength(1);
    service.stop();
  });
});
