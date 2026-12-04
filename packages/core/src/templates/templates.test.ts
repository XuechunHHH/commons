import { describe, expect, it } from "vitest";
import {
  BUILT_IN_TEMPLATES,
  FEATURE_WORK_TEMPLATE,
  RESEARCH_TEMPLATE,
  SIMPLE_TEMPLATE,
} from "./builtin.js";
import { templateFromLink, templateLink } from "./link.js";
import { decidePermission, pathMatches } from "./permission.js";
import {
  MAX_TEMPLATE_LENGTH,
  parseTemplate,
  parseTemplateJson,
  type Rule,
  rulesText,
  TemplateError,
  templateJson,
} from "./template.js";

const ASK_DELETE: Rule = {
  id: "ask-delete",
  kind: "ask-before",
  match: { tools: ["delete"] },
  reason: "ask before deleting",
};
const ASK_SECRETS: Rule = {
  id: "ask-secrets",
  kind: "ask-before",
  match: { text: ["secret"] },
  reason: "ask before secrets",
};
const REJECT_ENV: Rule = {
  id: "reject-env",
  kind: "always-reject",
  match: { paths: [".env"] },
  reason: "a person edits .env",
};
const REJECT_SECRETS: Rule = {
  id: "reject-secrets",
  kind: "always-reject",
  match: { text: ["secret"] },
  reason: "never secrets",
};
const GUIDE: Rule = { id: "guide", kind: "guide", text: "secret delete .env" };

describe("decidePermission", () => {
  it("matches each rule kind, and a guide never answers", () => {
    expect(decidePermission([ASK_DELETE], { tool: "delete", title: "Delete notes.md" })).toEqual({
      answer: "ask",
      rule: ASK_DELETE,
    });
    expect(decidePermission([REJECT_ENV], { tool: "edit", paths: ["/repo/.env"] })).toEqual({
      answer: "reject",
      rule: REJECT_ENV,
    });
    expect(
      decidePermission([GUIDE], { tool: "delete", title: "secret delete .env", paths: [".env"] }),
    ).toEqual({ answer: "ask", rule: null });
  });

  it("asks the person with no rule when nothing matches", () => {
    expect(decidePermission([ASK_DELETE, REJECT_ENV], { tool: "edit", paths: ["a.ts"] })).toEqual({
      answer: "ask",
      rule: null,
    });
    expect(decidePermission([], {})).toEqual({ answer: "ask", rule: null });
  });

  it("lets the first matching reject win over an ask, whatever the order", () => {
    const request = { tool: "delete", title: "Delete the secret file", paths: ["/repo/.env"] };
    for (const rules of [
      [ASK_DELETE, ASK_SECRETS, REJECT_ENV, REJECT_SECRETS],
      [REJECT_ENV, ASK_DELETE, REJECT_SECRETS],
      [ASK_SECRETS, REJECT_ENV, REJECT_SECRETS, ASK_DELETE],
    ]) {
      expect(decidePermission(rules, request)).toEqual({ answer: "reject", rule: REJECT_ENV });
    }
    expect(decidePermission([ASK_DELETE, REJECT_SECRETS, REJECT_ENV], request).rule).toBe(
      REJECT_SECRETS,
    );
    expect(decidePermission([ASK_SECRETS, ASK_DELETE], request).rule).toBe(ASK_SECRETS);
  });

  it("needs every field of a match, and any one value within a field", () => {
    const rule: Rule = {
      id: "both",
      kind: "always-reject",
      match: { tools: ["execute", "edit"], text: ["drop table", "truncate"] },
      reason: "no data loss",
    };
    expect(
      decidePermission([rule], { tool: "execute", title: "psql -c 'TRUNCATE x'" }).answer,
    ).toBe("reject");
    expect(decidePermission([rule], { tool: "read", title: "truncate" }).answer).toBe("ask");
    expect(decidePermission([rule], { tool: "execute", title: "ls" }).answer).toBe("ask");
    // Text is also searched in the paths and the raw input.
    expect(
      decidePermission([rule], { tool: "edit", input: { sql: "DROP TABLE users" } }).answer,
    ).toBe("reject");
    expect(decidePermission([rule], { tool: "edit", paths: ["/db/truncate.sql"] }).answer).toBe(
      "reject",
    );
  });

  it("matches globs by file name, at any depth, and case-insensitively", () => {
    expect(pathMatches(".env", "/home/ana/repo/.env")).toBe(true);
    expect(pathMatches(".env", "/home/ana/repo/.env.local")).toBe(false);
    expect(pathMatches(".env.*", "C:\\repo\\.ENV.local")).toBe(true);
    expect(pathMatches("*.pem", "/keys/server.pem")).toBe(true);
    expect(pathMatches("*.pem", "/keys/server.pem/readme")).toBe(false);
    expect(pathMatches("**/.ssh/**", "/home/ana/.ssh/id_ed25519")).toBe(true);
    expect(pathMatches(".ssh/*", "/home/ana/.ssh/config")).toBe(true);
    expect(pathMatches(".ssh/*", "/home/ana/.ssh/a/config")).toBe(false);
    expect(pathMatches("/etc/**", "/etc/hosts")).toBe(true);
    expect(pathMatches("/etc/**", "/home/etc/hosts")).toBe(false);
    expect(pathMatches("src/**/*.ts", "/repo/src/a/b/c.ts")).toBe(true);
    expect(pathMatches("src/**/*.ts", "/repo/src/c.ts")).toBe(true);
    expect(pathMatches("id_rsa?", "/k/id_rsa2")).toBe(true);
    expect(pathMatches("id_rsa?", "/k/id_rsa")).toBe(false);
  });

  it("matches a long path against many stars in linear time", () => {
    const glob = `${"*a".repeat(40)}*b`;
    const path = "a".repeat(5_000);
    const started = performance.now();
    expect(pathMatches(glob, path)).toBe(false);
    expect(pathMatches(`**/${"**/".repeat(20)}x`, `/${"d/".repeat(2_000)}y`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("the built-in templates", () => {
  it("are valid, with the sections the LLD names", () => {
    for (const template of BUILT_IN_TEMPLATES) {
      expect(parseTemplate(JSON.parse(templateJson(template)))).toEqual(template);
    }
    expect(SIMPLE_TEMPLATE.workItemSections).toEqual(["Tasks", "Decisions"]);
    expect(FEATURE_WORK_TEMPLATE.workItemSections).toEqual(["Requirements", "Design", "Tasks"]);
    expect(RESEARCH_TEMPLATE.workItemSections).toEqual(["Questions", "Findings", "Decisions"]);
  });

  it("stop feature work before credentials and before deleting data", () => {
    const rules = FEATURE_WORK_TEMPLATE.rules;
    expect(decidePermission(rules, { tool: "edit", paths: ["/repo/.env"] }).answer).toBe("reject");
    expect(decidePermission(rules, { tool: "edit", paths: ["/home/a/.aws/credentials"] })).toEqual(
      expect.objectContaining({ answer: "reject" }),
    );
    expect(decidePermission(rules, { tool: "execute", title: "cat ~/.ssh/id_rsa" }).answer).toBe(
      "reject",
    );
    expect(decidePermission(rules, { tool: "delete", paths: ["/repo/notes.md"] }).rule?.id).toBe(
      "delete-files",
    );
    expect(decidePermission(rules, { tool: "execute", title: "rm -rf build" }).rule?.id).toBe(
      "delete-data",
    );
    // Code that only reads process.env is not a credential file.
    expect(
      decidePermission(rules, {
        tool: "edit",
        paths: ["/repo/src/config.ts"],
        input: { newText: "process.env.PORT" },
      }),
    ).toEqual({ answer: "ask", rule: null });
  });

  it("give agents their rules as text", () => {
    const text = rulesText(FEATURE_WORK_TEMPLATE);
    expect(text).toContain("- Every work item states its requirements, then its design");
    expect(text).toContain(
      "- Never do this, a person does it: An agent stops before changing credential files",
    );
    expect(text).toContain("- Ask a person first: An agent asks a person before deleting files.");
  });
});

describe("template validation", () => {
  const valid = {
    id: "team",
    name: "Our team",
    version: 2,
    workItemSections: ["Goal", "Plan"],
    rules: [ASK_DELETE, GUIDE],
  };

  it("accepts a valid template unchanged", () => {
    expect(parseTemplate(valid)).toEqual(valid);
  });

  it("names each wrong field, and never echoes a value", () => {
    const bad = {
      ...valid,
      id: "Not A Slug",
      workItemSections: ["Plan", "plan", "two\nlines"],
      rules: [
        { id: "x", kind: "ask-before", match: {}, reason: "r" },
        { id: "x", kind: "allow", match: { tools: ["edit"] }, reason: "r" },
      ],
      extra: "secret-value",
    };
    let error: unknown;
    try {
      parseTemplate(bad);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TemplateError);
    const issues = (error as TemplateError).issues.map((issue) => issue.path);
    expect(issues).toEqual(
      expect.arrayContaining(["id", "workItemSections.2", "rules.0.match", "rules.1.kind", ""]),
    );
    expect((error as Error).message).not.toContain("secret-value");
  });

  it("rejects rule ids and sections that repeat", () => {
    expect(() => parseTemplate({ ...valid, rules: [ASK_DELETE, ASK_DELETE] })).toThrow(
      /rules\.1\.id: each rule id must be different/,
    );
    expect(() => parseTemplate({ ...valid, workItemSections: ["Plan", "PLAN"] })).toThrow(
      /workItemSections\.1/,
    );
  });

  it("reads JSON files, and refuses ones that are too long or not JSON", () => {
    expect(parseTemplateJson(JSON.stringify(valid))).toEqual(valid);
    expect(() => parseTemplateJson("{")).toThrow(/not valid JSON/);
    expect(() => parseTemplateJson(" ".repeat(MAX_TEMPLATE_LENGTH + 1))).toThrow(/longer than/);
  });
});

describe("template links", () => {
  it("carry a template in the fragment, unicode included", () => {
    const template = parseTemplate({
      ...FEATURE_WORK_TEMPLATE,
      id: "equipe",
      name: "Équipe 计划 ✓",
    });
    const link = templateLink(template, "https://commons.example/app?x=1");
    expect(link.startsWith("https://commons.example/app?x=1#template=")).toBe(true);
    expect(templateFromLink(link)).toEqual(template);
  });

  it("refuse links with no template or a broken one", () => {
    expect(() => templateFromLink("https://commons.example/app")).toThrow(/no template/);
    expect(() => templateFromLink("not a url")).toThrow(/not a valid URL/);
    expect(() => templateFromLink("https://commons.example/#template=!!!")).toThrow(TemplateError);
    const notATemplate = templateLink(SIMPLE_TEMPLATE, "https://x.example/").replace(
      /#template=.*/,
      `#template=${btoa('{"id":1}')}`,
    );
    expect(() => templateFromLink(notATemplate)).toThrow(/invalid template/);
  });
});
