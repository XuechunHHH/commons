// @vitest-environment happy-dom
// L1 component tests for "Copy into a real project": the quiet button on the
// sample's header, its confirm dialog, the copy's Brief with "To check: 1",
// and the note that shows once on the copy.

import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";
import { SAMPLE_ID } from "../../shared/sample";
import { renderWith, serviceClient } from "../../test/render";
import { startTestService } from "../../worker/test-support";
import { Brief } from "./Brief";
import { ProjectLayout } from "./ProjectLayout";

afterEach(() => {
  window.location.hash = "";
});

describe("copy into a real project", () => {
  it("confirms, makes the copy, opens it with a note, and To check shows 1", async () => {
    const { service } = await startTestService();
    const client = serviceClient(service);
    const { unmount } = renderWith(
      client,
      <ProjectLayout project={SAMPLE_ID} tab="brief">
        <p>Brief content</p>
      </ProjectLayout>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Copy into a real project" }));
    const dialog = screen.getByRole("dialog", { name: "Copy into a real project" });
    expect(
      within(dialog).getByText(
        "Makes a project you own, with this story. You can invite teammates.",
      ),
    ).toBeTruthy();
    const results = await axe.run(document.body, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Make my copy" }));

    // The page goes to the copy's Brief.
    await expect.poll(() => window.location.hash).toMatch(/^#\/p\/[^/]+$|^#\/p\/[^/]+\/brief$/);
    const copy = (await service.handle("overview", { now: Date.now() })).projects.find(
      (project) => project.id !== SAMPLE_ID,
    );
    expect(copy?.name).toBe("Billing rewrite copy");
    const id = copy?.id ?? "";
    expect(window.location.hash).toContain(id);
    unmount();

    const shown = renderWith(
      client,
      <ProjectLayout project={id} tab="brief">
        <Brief project={id} />
      </ProjectLayout>,
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: "Billing rewrite copy" }),
    ).toBeTruthy();
    const note = screen.getByText("This is your copy").parentElement as HTMLElement;
    expect(note.textContent).toBe("This is your copyInvite a teammate from Settings.");
    expect(within(note).getByRole("link", { name: "Settings" }).getAttribute("href")).toBe(
      `#/p/${id}/settings`,
    );
    expect(screen.queryByRole("button", { name: "Copy into a real project" })).toBeNull();
    expect(await screen.findByRole("region", { name: "To check: 1" })).toBeTruthy();
    shown.unmount();

    // The note shows once.
    renderWith(
      client,
      <ProjectLayout project={id} tab="brief">
        <p>Brief content</p>
      </ProjectLayout>,
    );
    await screen.findByRole("heading", { level: 1, name: "Billing rewrite copy" });
    expect(screen.queryByText("This is your copy")).toBeNull();
  });
});
