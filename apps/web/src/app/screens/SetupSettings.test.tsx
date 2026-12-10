// @vitest-environment happy-dom
// Settings, Shared setup (LLD-13), against a real service: the lists of
// skills and MCP servers, sharing a skill with the trust note and the count
// of secrets removed, sharing a server and the refusal of one with a
// secret, removing, and the command-line splitter.

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderWith, serviceClient } from "../../test/render";
import { startTestService } from "../../worker/test-support";
import { SetupSettings, serverFieldOf, splitCommandLine, splitNames } from "./SetupSettings";

const AWS_KEY = "AKIAABCDEFGHIJKLMNOP";

async function fresh() {
  const started = await startTestService();
  const { id } = await started.service.handle("createProject", {
    name: "Launch",
    goal: "Ship it.",
    template: "",
  });
  return { ...started, project: id };
}

describe("the shared setup in Settings", () => {
  it("lists skills and servers, with the body as plain text and the approve command", async () => {
    const { service, project } = await fresh();
    await service.handle("shareSkill", {
      project,
      text: "---\nname: release-notes\ndescription: How we write notes\n---\n\n# Notes\n<img src=x onerror=alert(1)>",
    });
    await service.handle("shareMcpServer", {
      project,
      name: "linear",
      description: "Our Linear workspace",
      transport: { type: "stdio", command: "npx", args: ["-y", "@acme/linear"] },
      env: ["LINEAR_API_KEY"],
    });
    const { container } = renderWith(serviceClient(service), <SetupSettings project={project} />);
    const skills = await screen.findByRole("list", { name: "Shared skills" });
    expect(within(skills).getByText("release-notes")).toBeTruthy();
    expect(within(skills).getByText("How we write notes")).toBeTruthy();
    expect(within(skills).getByText(/Shared by you/)).toBeTruthy();
    // The markdown shows as text: no element is made from it.
    expect(within(skills).getByText(/<img src=x onerror=alert\(1\)>/)).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    const servers = screen.getByRole("list", { name: "Shared MCP servers" });
    expect(within(servers).getByText("npx -y @acme/linear")).toBeTruthy();
    expect(
      within(
        within(servers).getByRole("list", { name: "Environment variables for linear" }),
      ).getByText("LINEAR_API_KEY"),
    ).toBeTruthy();
    expect(within(servers).getByText("commons setup approve linear")).toBeTruthy();
    expect(within(servers).getByText(/Runs only on computers that approve it/)).toBeTruthy();
    service.stop();
  });

  it("shares a pasted skill, shows the trust note, and says how many secrets it removed", async () => {
    const { service, project } = await fresh();
    renderWith(serviceClient(service), <SetupSettings project={project} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share a skill" }));
    const dialog = screen.getByRole("dialog", { name: "Share a skill" });
    expect(
      within(dialog).getByText(
        "Skills are instructions your agents follow. Share only skills you trust.",
      ),
    ).toBeTruthy();
    const field = within(dialog).getByLabelText("SKILL.md");
    await user.click(field);
    await user.paste(
      `---\nname: deploys\ndescription: How we deploy\n---\n\nUse key ${AWS_KEY} never.`,
    );
    await user.click(within(dialog).getByRole("button", { name: "Share skill" }));
    expect(await screen.findByText("Shared deploys. Removed 1 secret first.")).toBeTruthy();
    const skills = await screen.findByRole("list", { name: "Shared skills" });
    expect(within(skills).getByText("deploys")).toBeTruthy();
    expect(within(skills).queryByText(new RegExp(AWS_KEY))).toBeNull();
    service.stop();
  });

  it("uploads a .md file into the form", async () => {
    const { service, project } = await fresh();
    renderWith(serviceClient(service), <SetupSettings project={project} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share a skill" }));
    const dialog = screen.getByRole("dialog", { name: "Share a skill" });
    const file = new File(["---\nname: up\ndescription: Uploaded\n---\n\nHi."], "SKILL.md", {
      type: "text/markdown",
    });
    await user.upload(within(dialog).getByTestId("skill-file"), file);
    await waitFor(() =>
      expect((within(dialog).getByLabelText("SKILL.md") as HTMLTextAreaElement).value).toContain(
        "name: up",
      ),
    );
    service.stop();
  });

  it("shares an MCP server, and refuses one with a secret in its words", async () => {
    const { service, project } = await fresh();
    renderWith(serviceClient(service), <SetupSettings project={project} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share an MCP server" }));
    const dialog = screen.getByRole("dialog", { name: "Share an MCP server" });
    await user.type(within(dialog).getByLabelText("Name"), "tools");
    await user.type(within(dialog).getByLabelText("Description"), "Team tools");
    await user.type(within(dialog).getByLabelText("Command or URL"), `tools --key ${AWS_KEY}`);
    await user.click(within(dialog).getByRole("button", { name: "Share server" }));
    expect(
      await within(dialog).findByText(
        "Argument 2 looks like it holds an AWS access key id. Commons never shares secrets: remove it.",
      ),
    ).toBeTruthy();
    const command = within(dialog).getByLabelText("Command or URL");
    expect(command.getAttribute("aria-describedby")).toContain("error");
    await user.clear(command);
    await user.type(command, "https://mcp.example.com/tools");
    await user.type(within(dialog).getByLabelText("Environment variables"), "TOOLS_KEY, OTHER");
    await user.click(within(dialog).getByRole("button", { name: "Share server" }));
    expect(await screen.findByText("Shared tools.")).toBeTruthy();
    const servers = await screen.findByRole("list", { name: "Shared MCP servers" });
    expect(within(servers).getByText("https://mcp.example.com/tools")).toBeTruthy();
    expect(within(servers).getByText("OTHER")).toBeTruthy();
    service.stop();
  });

  it("removes a skill", async () => {
    const { service, project } = await fresh();
    await service.handle("shareSkill", {
      project,
      text: "---\nname: old-skill\ndescription: Old\n---\n\nOld.",
    });
    const client = serviceClient(service);
    renderWith(client, <SetupSettings project={project} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Remove old-skill" }));
    expect(await screen.findByText("Removed old-skill.")).toBeTruthy();
    expect(await screen.findByText("No shared skills yet.")).toBeTruthy();
    service.stop();
  });

  it("splits a command line on spaces and quotes, and env names on commas", () => {
    expect(splitCommandLine(`npx -y '@acme/a b' "c d"`)).toEqual(["npx", "-y", "@acme/a b", "c d"]);
    expect(splitCommandLine("run ''")).toEqual(["run", ""]);
    expect(splitCommandLine("run 'open")).toBeNull();
    expect(splitNames("A_KEY, B_KEY  C")).toEqual(["A_KEY", "B_KEY", "C"]);
    // A refusal shows under the field it is about.
    expect(serverFieldOf("An environment variable name is capital letters")).toBe("env");
    expect(serverFieldOf("A server needs a description of one line")).toBe("description");
    expect(serverFieldOf("A server name is 1 to 63 lowercase letters")).toBe("name");
    expect(serverFieldOf("Argument 2 looks like it holds a token")).toBe("command");
  });
});
