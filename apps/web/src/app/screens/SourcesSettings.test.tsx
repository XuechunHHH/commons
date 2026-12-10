// @vitest-environment happy-dom
// Settings, Sources (LLD-10): add a repo with a token in a password field,
// import it, see the counts, and remove it, against a real service whose
// GitHub is a fake.

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { SAMPLE_ID } from "../../shared/sample";
import { fakeGitHub, REPO } from "../../test/github";
import { renderWith, serviceClient } from "../../test/render";
import { startTestService } from "../../worker/test-support";
import { SourcesSettings } from "./SourcesSettings";

const TOKEN = "github_pat_11FAKE0123456789_ui";

describe("Settings, Sources", () => {
  it("adds a repo, imports it, shows the counts, and removes it", async () => {
    const github = fakeGitHub();
    const { service } = await startTestService({ github });
    renderWith(serviceClient(service), <SourcesSettings project={SAMPLE_ID} />);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("GitHub repo"), `https://github.com/${REPO}`);
    const token = screen.getByLabelText("Token (optional)");
    expect(token.getAttribute("type")).toBe("password");
    await user.type(token, TOKEN);
    await user.click(screen.getByRole("button", { name: "Add and import" }));

    const list = await screen.findByRole("list", { name: "Connected sources" });
    await waitFor(() =>
      expect(
        within(list).getByText(/2 new versions \(1 issue, 0 pull requests, 1 milestone/),
      ).toBeTruthy(),
    );
    expect(within(list).getByRole("link", { name: REPO }).getAttribute("href")).toBe(
      `https://github.com/${REPO}`,
    );
    expect(within(list).getByText("With a token")).toBeTruthy();
    // The field is cleared, and the token is never shown again.
    expect((token as HTMLInputElement).value).toBe("");
    expect(document.body.textContent).not.toContain(TOKEN);

    await user.click(within(list).getByRole("button", { name: "Import now" }));
    await waitFor(() => expect(within(list).getByText(/0 new versions/)).toBeTruthy());

    await user.click(within(list).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "Connected sources" })).toBeNull(),
    );
    service.stop();
  });

  it("shows why a classic token is refused", async () => {
    const { service } = await startTestService({ github: fakeGitHub() });
    renderWith(serviceClient(service), <SourcesSettings project={SAMPLE_ID} />);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("GitHub repo"), REPO);
    await user.type(screen.getByLabelText("Token (optional)"), `ghp_${"a".repeat(36)}`);
    await user.click(screen.getByRole("button", { name: "Add and import" }));
    const message = await screen.findByText(/classic GitHub token/);
    // It is the token field's error, and the repo field has none.
    expect(screen.getByLabelText("Token (optional)").getAttribute("aria-describedby")).toContain(
      message.id,
    );
    await user.clear(screen.getByLabelText("Token (optional)"));
    await user.clear(screen.getByLabelText("GitHub repo"));
    await user.type(screen.getByLabelText("GitHub repo"), "https://gitlab.com/a/b");
    await user.click(screen.getByRole("button", { name: "Add and import" }));
    const repoMessage = await screen.findByText(/Enter a GitHub repo/);
    expect(screen.getByLabelText("GitHub repo").getAttribute("aria-describedby")).toContain(
      repoMessage.id,
    );
    service.stop();
  });
  it("saves an optional GitHub write token apart, and refuses a classic one", async () => {
    const { service } = await startTestService({ github: fakeGitHub() });
    renderWith(serviceClient(service), <SourcesSettings project={SAMPLE_ID} />);
    const user = userEvent.setup();
    const field = await screen.findByLabelText("GitHub write token (optional)");
    expect(field.getAttribute("type")).toBe("password");
    expect(screen.getByText(/Issues read and write/)).toBeTruthy();
    await user.type(field, `ghp_${"a".repeat(36)}`);
    await user.click(screen.getByRole("button", { name: "Save write token" }));
    expect(await screen.findByText(/classic GitHub token/)).toBeTruthy();
    await user.clear(field);
    await user.type(field, `${TOKEN}_write`);
    await user.click(screen.getByRole("button", { name: "Save write token" }));
    expect(await screen.findByText("A write token is saved in this browser.")).toBeTruthy();
    expect((field as HTMLInputElement).value).toBe("");
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(await service.handle("sources", { project: SAMPLE_ID })).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Remove write token" }));
    await waitFor(() =>
      expect(screen.queryByText("A write token is saved in this browser.")).toBeNull(),
    );
    service.stop();
  });
});
