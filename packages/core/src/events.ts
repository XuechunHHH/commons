// Event types, their validation, and their IDs. Every write in Commons is one
// of these immutable events, and the graph is computed from them.

import { type ZodError, z } from "zod";
import {
  CanonicalJsonError,
  canonicalJson,
  compareCodeUnits,
  isWellFormedString,
} from "./canonical.js";
import { compareHlc, HLC_PATTERN, MAX_CLOCK_DRIFT_MS, parseHlc } from "./clock.js";
import { MAX_JSON_DEPTH } from "./crypto/bytes.js";
import { sha256Hex } from "./hash.js";
import {
  AGENT_ID_PATTERN,
  EVENT_ID_PATTERN,
  MEMBER_ID_PATTERN,
  PROJECT_ID_PATTERN,
  TEMPLATE_ID_PATTERN,
} from "./ids.js";

/**
 * The schema version this code writes and projects.
 *
 * The lockstep rule: optional fields added to a kind this version already
 * has (such as `FactAdded.workItem` or `MemberAdded.invite`) stay version 1,
 * and every schema is strict, so a peer whose code predates a field refuses
 * any event that sets it. Every peer of a project, web app and daemon alike,
 * must run code that knows a field before any peer writes it. A new kind is
 * safe without that: older code stores an unknown kind and projects it after
 * an upgrade. A change older code must be able to store, not refuse, needs
 * version 2. The shared setup kinds (LLD-13: SkillShared, McpServerShared,
 * SetupRemoved) are such new kinds, so they stay version 1 too, as does
 * LLD-14's DecisionReaffirmed. The `folder` source system (LLD-10, local
 * markdown folders) is a new value of `SourceItemSeen.system`, and makes
 * `url` optional for that system, so it also stays version 1 under this
 * rule: a peer whose code predates it refuses a folder item, so every
 * teammate upgrades before anyone connects a folder.
 */
export const EVENT_SCHEMA_VERSION = 1;

/** The longest text field an event may hold, in UTF-16 code units. */
export const MAX_TEXT_LENGTH = 10_000;

/** The longest name or title an event may hold. */
export const MAX_NAME_LENGTH = 200;

/** The longest list an event may hold. */
export const MAX_LIST_LENGTH = 50;

/** The longest reserved signature string. LLD-05 defines its content. */
export const MAX_SIG_LENGTH = 1_024;

/**
 * The longest canonical JSON an event may have, in UTF-16 code units. It
 * bounds events of kinds and versions this code does not know, whose fields
 * have no other limit.
 */
export const MAX_EVENT_LENGTH = 1_000_000;

/** The longest a claim may last after it was made: 7 days. */
export const MAX_CLAIM_MS = 7 * 24 * 60 * 60 * 1000;

/** The kinds of source a fact can cite. */
export const SOURCE_KINDS = ["file", "url", "command", "other"] as const;

/** Who a fact is for: only its author, or the whole project. */
export const FACT_SCOPES = ["private", "project"] as const;

/** A fact's scope. */
export type FactScope = (typeof FACT_SCOPES)[number];

/** The scope of a fact whose event does not say. */
export const DEFAULT_FACT_SCOPE = "private" satisfies FactScope;

/** The statuses a task can have. */
export const TASK_STATUSES = ["todo", "doing", "blocked", "done"] as const;

/** A task status. */
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** The status of a task that has had no status change. */
export const INITIAL_TASK_STATUS = "todo" satisfies TaskStatus;

/** Every event kind, in the order the LLD lists them. */
export const EVENT_KINDS = [
  "MemberAdded",
  "DeviceAdded",
  "DeviceRemoved",
  "KeyRotated",
  "FactAdded",
  "DecisionMade",
  "WorkItemOpened",
  "WorkItemClosed",
  "TaskCreated",
  "TaskStatusChanged",
  "Claimed",
  "Released",
  "HandedOff",
  "Retracted",
  "WorkItemRenamed",
  "TaskRenamed",
  "TemplateChosen",
  "SourceItemSeen",
  "UpdateProposed",
  "UpdateDecided",
  "UpdateSent",
  "SkillShared",
  "McpServerShared",
  "SetupRemoved",
  "DecisionReaffirmed",
] as const;

/**
 * The kinds of event a `Retracted` can target. A release and a retraction
 * cannot be retracted: the history of a release or retraction stays.
 */
export const RETRACTABLE_KINDS = [
  "FactAdded",
  "DecisionMade",
  "WorkItemOpened",
  "TaskCreated",
  "Claimed",
  "HandedOff",
  "WorkItemRenamed",
  "TaskRenamed",
  // Targets a source item's derived ID (`sourceEntityId`), not one event,
  // and hides every version of the item (LLD-10).
  "SourceItemSeen",
] as const;

/** A kind of event a `Retracted` can target. */
export type RetractableKind = (typeof RETRACTABLE_KINDS)[number];

/**
 * The systems a source item can come from (LLD-10). `folder` is a local
 * markdown folder that the daemon reads; see EVENT_SCHEMA_VERSION for why
 * it stays version 1.
 */
export const SOURCE_SYSTEMS = ["github", "notion", "folder"] as const;

/** A system a source item comes from. */
export type SourceSystem = (typeof SOURCE_SYSTEMS)[number];

/** The systems whose items have a page on the web, and so a `url`. */
export const WEB_SOURCE_SYSTEMS = ["github", "notion"] as const;

/** A system whose items have a page on the web. */
export type WebSourceSystem = (typeof WEB_SOURCE_SYSTEMS)[number];

/**
 * The one host each web system's item URLs may name. A source item's `url`
 * is https on exactly this host, so a card never links anywhere else. A
 * folder item has no `url`, so no event carries a local path.
 */
export const SOURCE_URL_HOSTS = {
  github: "github.com",
  notion: "www.notion.so",
} as const satisfies Record<WebSourceSystem, string>;

/** Whether a system's items have a page on the web, and so must have a `url`. */
export function isWebSourceSystem(system: SourceSystem): system is WebSourceSystem {
  return (WEB_SOURCE_SYSTEMS as readonly string[]).includes(system);
}

/** The kinds of source item. */
export const SOURCE_ITEM_TYPES = [
  "issue",
  "pull",
  "milestone",
  "project-item",
  "doc",
  "page",
  "row",
] as const;

/** A kind of source item. */
export type SourceItemType = (typeof SOURCE_ITEM_TYPES)[number];

/**
 * A source item's normalized status, for the board. The system's own word,
 * such as "merged" or a Notion status, is in `state`.
 */
export const SOURCE_ITEM_STATUSES = ["open", "doing", "done", "closed"] as const;

/** A source item's normalized status. */
export type SourceItemStatus = (typeof SOURCE_ITEM_STATUSES)[number];

/** Where an import ran, for the change feed. */
export const SOURCE_IMPORT_PLACES = ["browser", "daemon"] as const;

/** The longest external ID or link a source item may hold. */
export const MAX_EXTERNAL_ID_LENGTH = 512;

/** The longest source item excerpt: the body, cut at this many UTF-16 code units. */
export const MAX_EXCERPT_LENGTH = 4_000;

/** The longest system state, such as "merged" or a Projects column. */
export const MAX_STATE_LENGTH = 64;

/** The most fields a source item may hold, and the longest name and value of one. */
export const MAX_SOURCE_FIELDS = 32;
export const MAX_FIELD_NAME_LENGTH = 64;
export const MAX_FIELD_VALUE_LENGTH = 256;

/** The most links (externalIds it refers to) a source item may hold. */
export const MAX_SOURCE_LINKS = 64;

/** The longest source item URL. */
export const MAX_SOURCE_URL_LENGTH = 2_048;

/** The longest comment a proposed update may add to a GitHub issue or a Notion page (LLD-12). */
export const MAX_UPDATE_COMMENT_LENGTH = 2_000;

/** The GitHub issue states a proposed update may set. */
export const UPDATE_ISSUE_STATES = ["open", "closed"] as const;

/** A GitHub issue state a proposed update may set. */
export type UpdateIssueState = (typeof UPDATE_ISSUE_STATES)[number];

/** How a person decides a proposed update. */
export const UPDATE_DECISIONS = ["approved", "dismissed"] as const;

/** A person's decision on a proposed update. */
export type UpdateDecision = (typeof UPDATE_DECISIONS)[number];

/**
 * What a send of an approved update did: `sent`, or `stale` when the item
 * changed or is gone since the proposal, or `failed` when the system refused it.
 */
export const UPDATE_OUTCOMES = ["sent", "stale", "failed"] as const;

/** What a send of an approved update did. */
export type UpdateOutcome = (typeof UPDATE_OUTCOMES)[number];

/**
 * A shared skill's or MCP server's name (LLD-13): lowercase letters, digits,
 * and "-", starting with a letter or digit, at most 63 characters, so it can
 * be an MCP prompt name (`skill:<name>`) and a URI segment as it is.
 */
export const SETUP_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** An environment variable's name, as a shared MCP server lists the ones it needs. */
export const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The longest shared skill body: 32 KB of UTF-8. */
export const MAX_SKILL_BYTES = 32 * 1024;

/** The longest description of a shared skill or MCP server. */
export const MAX_SETUP_DESCRIPTION_LENGTH = 300;

/** The most arguments a shared stdio MCP server may have. */
export const MAX_MCP_ARGS = 32;

/** The most environment variable names a shared MCP server may list. */
export const MAX_MCP_ENV = 16;

/** The most shared skills a project shows. The Projector leaves out the names past it. */
export const MAX_SHARED_SKILLS = 50;

/** The most shared MCP servers a project shows. */
export const MAX_SHARED_MCP_SERVERS = 20;

/** The ways a shared MCP server is reached. */
export const MCP_TRANSPORT_TYPES = ["stdio", "http"] as const;

// An event kind's shape, so a kind this code does not know can still be
// stored: a capital letter, then letters.
const EVENT_KIND_PATTERN = /^[A-Z][A-Za-z]{0,63}$/;

// The message for a field the schema does not have. zod's own message repeats
// the field name, which comes from the sender and may hold anything.
const UNKNOWN_FIELD_MESSAGE = "unknown field";

const memberId = z.string().regex(MEMBER_ID_PATTERN, "must be a member id");
const entityId = z
  .string()
  .regex(EVENT_ID_PATTERN, "must be an event ID (64 lowercase hex digits)");
// Every free-text field must be valid Unicode, so both Relate builds store
// it, and store it the same way.
const unicode = z.string().refine(isWellFormedString, "must be valid Unicode (no lone surrogate)");
// Validation never transforms a value, because the event ID hashes exactly
// what was received. So "not blank" is a check, not a trim.
const isNotBlank = (value: string) => value.trim().length > 0;
const name = unicode.max(MAX_NAME_LENGTH).refine(isNotBlank, "must not be blank");
const text = unicode.max(MAX_TEXT_LENGTH).refine(isNotBlank, "must not be blank");
const entityIds = z.array(entityId).min(1).max(MAX_LIST_LENGTH);
// A source item's ID in its system, such as "owner/repo#123": printable, no
// space or control character, so a reference such as "github:owner/repo#123"
// reads back as exactly one item.
const externalId = unicode
  .min(1)
  .max(MAX_EXTERNAL_ID_LENGTH)
  .refine((value) => !/[\s\p{Cc}]/u.test(value), "must have no space or control character");
// An https URL that names no user, port, or anything the URL parser would
// rewrite: the parsed URL must equal the text. Which host is allowed depends
// on the system, checked with the whole event.
const httpsUrl = unicode.max(MAX_SOURCE_URL_LENGTH).refine(isPlainHttpsUrl, "must be an https URL");
const setupName = z
  .string()
  .regex(SETUP_NAME_PATTERN, "must be lowercase letters, digits, and -, at most 63");
// A control or format character, such as a line break, an escape, or a
// bidi override. A person reads a shared server's description, command, and
// arguments before approving it, so none may hold one: a peer's event could
// otherwise print fake lines on the approval screen.
export const CONTROL_CHARACTER = /[\p{Cc}\p{Cf}]/u;
const hasNoControl = (value: string) => !CONTROL_CHARACTER.test(value);
const setupDescription = unicode
  .max(MAX_SETUP_DESCRIPTION_LENGTH)
  .refine(isNotBlank, "must not be blank")
  .refine(hasNoControl, "must be one line with no control characters");
const setupWord = name.refine(hasNoControl, "must have no control characters");
const utf8 = new TextEncoder();
const skillBody = unicode
  .refine(isNotBlank, "must not be blank")
  .refine(
    (value) => value.length <= MAX_SKILL_BYTES && utf8.encode(value).length <= MAX_SKILL_BYTES,
    `must be at most ${MAX_SKILL_BYTES} bytes of UTF-8`,
  );
const envName = z.string().regex(ENV_NAME_PATTERN, "must be an environment variable name");

/**
 * A 32-byte public key as unpadded base64url: an Ed25519 signing key or an
 * X25519 box key (LLD-05). A device's ID is its signing key.
 */
export const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/** A 64-byte Ed25519 signature as unpadded base64url: 86 characters. */
export const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{85}[AQgw]$/;

const publicKey = z.string().regex(PUBLIC_KEY_PATTERN, "must be a 32-byte base64url public key");
/**
 * A device's two public keys and its proof that it holds the signing key
 * (LLD-05 `proveDeviceKeys`). Its ID is `sign`.
 */
const deviceKeys = z.strictObject({
  sign: publicKey,
  box: publicKey,
  proof: z.string().regex(SIGNATURE_PATTERN, "must be a 64-byte base64url signature"),
});

const source = z.strictObject({
  kind: z.enum(SOURCE_KINDS),
  ref: text,
});
// A work item section's heading, such as "Requirements": one line, with no
// space at either end, so a markdown heading can hold it.
const sectionName = name
  .refine((value) => !/[\r\n]/.test(value), "must be one line")
  .refine((value) => value === value.trim(), "must not start or end with a space");

const bodies = {
  // `device` is the member's first device, with its proof of holding the key.
  // LLD-05 requires it on a MemberAdded that admits a member to a synced
  // project: the member ID must be the hash of `device.sign`, and an
  // invite-signed MemberAdded must name its own author as `member`. A
  // local-only project may leave it out.
  //
  // `invite` is the invite key that signed this MemberAdded, set exactly on
  // an invite-signed one. When peers saw different MemberAdded events spend
  // one invite, only the lowest event ID counts (LLD-04), and the Projector
  // reads the invite from here.
  MemberAdded: z.strictObject({
    member: memberId,
    name,
    device: deviceKeys.optional(),
    invite: publicKey.optional(),
  }),
  // Another device of `member`, signed by one of the member's current
  // devices, so its author is the member.
  DeviceAdded: z.strictObject({ member: memberId, device: deviceKeys }),
  // Stops `device` from signing from `fromEpoch` on. LLD-05 accepts it only
  // when it is sealed in `fromEpoch` itself, after the KeyRotated to that
  // epoch, by the member or an admin of that epoch's manifest; the graph
  // records it as a claim (see the Projector).
  DeviceRemoved: z.strictObject({
    member: memberId,
    device: publicKey,
    fromEpoch: z.int().positive(),
  }),
  // The project key moved to `epoch`. `rotation` and `manifest` are LLD-05's
  // signed KeyRotation and the relay manifest it names; crypto verifies them.
  KeyRotated: z.strictObject({
    epoch: z.int().positive(),
    keyId: publicKey,
    rotation: z.record(z.string(), z.unknown()),
    manifest: z.record(z.string(), z.unknown()),
  }),
  FactAdded: z.strictObject({
    text,
    sources: z.array(source).min(1, "a fact needs at least one source").max(MAX_LIST_LENGTH),
    about: z.array(name).min(1).max(MAX_LIST_LENGTH).optional(),
    task: entityId.optional(),
    contradicts: entityIds.optional(),
    scope: z.enum(FACT_SCOPES).optional(),
    estimate: z.boolean().optional(),
    // The work item this fact is part of, and the section of it the fact is,
    // such as its requirements. A section needs a work item.
    workItem: entityId.optional(),
    section: sectionName.optional(),
  }),
  DecisionMade: z.strictObject({
    choice: text,
    reason: unicode.max(MAX_TEXT_LENGTH).refine(isNotBlank, "a decision needs a non-empty reason"),
    supersedes: entityIds.optional(),
    basedOn: entityIds.optional(),
    workItem: entityId.optional(),
    // Where the decision was written down, such as an imported file and commit.
    source: source.optional(),
  }),
  WorkItemOpened: z.strictObject({ title: name, goal: text.optional(), source: source.optional() }),
  WorkItemClosed: z.strictObject({
    workItem: entityId,
    moves: z
      .array(z.strictObject({ task: entityId, to: entityId }))
      .max(MAX_LIST_LENGTH)
      .refine(
        (moves) => new Set(moves.map((move) => move.task)).size === moves.length,
        "each task can move only once",
      ),
  }),
  TaskCreated: z.strictObject({
    title: name,
    workItem: entityId.optional(),
    source: source.optional(),
  }),
  TaskStatusChanged: z.strictObject({
    task: entityId,
    status: z.enum(TASK_STATUSES),
    note: text.optional(),
  }),
  Claimed: z.strictObject({ task: entityId, until: z.int().positive() }),
  Released: z.strictObject({ claim: entityId }),
  HandedOff: z.strictObject({
    task: entityId,
    done: text,
    remaining: text,
    to: memberId.optional(),
  }),
  Retracted: z.strictObject({
    target: entityId,
    targetKind: z.enum(RETRACTABLE_KINDS, "must be a kind of event that can be retracted"),
    reason: text,
  }),
  // A new title. The title with the latest clock wins, the open counting as
  // the first.
  WorkItemRenamed: z.strictObject({ workItem: entityId, title: name }),
  TaskRenamed: z.strictObject({ task: entityId, title: name }),
  // The project's template (LLD-08), by ID and version. Only the project
  // creator's choice counts, and the latest one wins.
  TemplateChosen: z.strictObject({
    template: z.string().regex(TEMPLATE_ID_PATTERN, "must be a template id"),
    version: z.int().positive(),
  }),
  // One version of an item from GitHub or Notion (LLD-10). The item's ID is
  // derived from (project, system, externalId), so every importer names the
  // same node, and the version with the latest `updatedAt` wins.
  SourceItemSeen: z.strictObject({
    system: z.enum(SOURCE_SYSTEMS),
    // github: "owner/repo#123", "owner/repo/milestone/4",
    // "owner/repo/doc/docs/adr/0003.md", "project/<node id>/item/<node id>";
    // notion: the page or row UUID;
    // folder: "<folder label>/<path in the folder>", or the label alone for the folder.
    externalId,
    type: z.enum(SOURCE_ITEM_TYPES),
    // Required for a web system, and absent for a folder (checked with the
    // whole event).
    url: httpsUrl.optional(),
    title: name,
    status: z.enum(SOURCE_ITEM_STATUSES),
    state: unicode.min(1).max(MAX_STATE_LENGTH).optional(),
    // The system's own updated time, in UTC.
    updatedAt: z.iso.datetime(),
    excerpt: unicode.max(MAX_EXCERPT_LENGTH).refine(isNotBlank, "must not be blank").optional(),
    // Labels, assignees, iteration, due date (SOURCE_FIELDS).
    fields: z
      .record(unicode.min(1).max(MAX_FIELD_NAME_LENGTH), unicode.max(MAX_FIELD_VALUE_LENGTH))
      .refine(
        (fields) => Object.keys(fields).length <= MAX_SOURCE_FIELDS,
        `must have at most ${MAX_SOURCE_FIELDS} fields`,
      )
      .optional(),
    // The externalId of its milestone, project, or Notion database.
    parent: externalId.optional(),
    // The externalIds it refers to, such as the issue a PR closes.
    links: z.array(externalId).max(MAX_SOURCE_LINKS).optional(),
    via: z.enum(SOURCE_IMPORT_PLACES),
  }),
  // A proposed change to a GitHub issue or PR, or a Notion row (LLD-12): at
  // most one state or status change, and at most one comment. Nothing is
  // sent until a person approves it. `target` is the source item's derived
  // ID, which the Projector checks against `system` and `externalId`.
  UpdateProposed: z.strictObject({
    target: entityId,
    // A folder is read-only, and nothing is ever sent to it.
    system: z.enum(WEB_SOURCE_SYSTEMS),
    externalId,
    // The item's `updatedAt` when the proposal was made, so a send can tell
    // whether the item changed since.
    baseUpdatedAt: z.iso.datetime(),
    // The item's state or status then, such as "open" or "In progress", so
    // a send can tell whether it changed since, whatever the clocks say.
    baseState: unicode.min(1).max(MAX_STATE_LENGTH).optional(),
    change: z
      .array(
        z.discriminatedUnion("op", [
          // A GitHub issue's state. A PR is never closed or merged.
          z.strictObject({ op: z.literal("set-state"), to: z.enum(UPDATE_ISSUE_STATES) }),
          // A Notion row's status or select property, to an existing option.
          z.strictObject({ op: z.literal("set-status"), property: name, to: name }),
          z.strictObject({
            op: z.literal("comment"),
            text: unicode.max(MAX_UPDATE_COMMENT_LENGTH).refine(isNotBlank, "must not be blank"),
          }),
        ]),
      )
      .min(1)
      .max(2),
    // The task, decisions, or facts behind it.
    because: entityIds.optional(),
    // One short line for the person who approves it.
    reason: name,
  }),
  // A person's decision. The first by clock, then the lowest event ID, wins.
  UpdateDecided: z.strictObject({
    proposal: entityId,
    decision: z.enum(UPDATE_DECISIONS),
  }),
  // What a device's send of an approved update did.
  UpdateSent: z.strictObject({
    proposal: entityId,
    outcome: z.enum(UPDATE_OUTCOMES),
    // The GitHub comment's URL, or why it failed.
    detail: text.optional(),
  }),
  // A skill shared with the project (LLD-13): markdown instructions every
  // agent of the project gets as an MCP prompt and resource. The latest
  // version of a name by clock is the current one. The writer scrubs the
  // body of secrets before it writes (`skillSharedBody`).
  SkillShared: z.strictObject({
    name: setupName,
    description: setupDescription,
    body: skillBody,
    // An earlier version of the same skill.
    replaces: entityId.optional(),
  }),
  // An MCP server config shared with the project (LLD-13). It runs only on a
  // device whose person approved this exact version. It holds the names of
  // the environment variables it needs, never their values.
  McpServerShared: z.strictObject({
    name: setupName,
    description: setupDescription,
    transport: z.discriminatedUnion("type", [
      z.strictObject({
        type: z.literal("stdio"),
        command: setupWord,
        args: z.array(setupWord).max(MAX_MCP_ARGS),
      }),
      z.strictObject({ type: z.literal("http"), url: httpsUrl }),
    ]),
    env: z
      .array(envName)
      .max(MAX_MCP_ENV)
      .refine((names) => new Set(names).size === names.length, "each name only once"),
    replaces: entityId.optional(),
  }),
  // Removes a shared skill or MCP server: the version `target` names, and
  // every earlier version of its name.
  SetupRemoved: z.strictObject({ target: entityId }),
  // A person says a decision still holds (LLD-14), so `check` stops flagging
  // it for any cause older than this event. Only a person writes it.
  DecisionReaffirmed: z.strictObject({ decision: entityId, reason: text }),
} satisfies Record<(typeof EVENT_KINDS)[number], z.ZodType>;

const projectId = z.string().regex(PROJECT_ID_PATTERN, "must be a project id");
const agentId = z.string().regex(AGENT_ID_PATTERN, "must be an agent name");
const hlc = z.string().regex(HLC_PATTERN, "must be a hybrid logical clock value");
const sig = unicode.min(1).max(MAX_SIG_LENGTH);

function variant<K extends keyof typeof bodies>(kind: K) {
  return z.strictObject({
    v: z.literal(EVENT_SCHEMA_VERSION),
    kind: z.literal(kind),
    project: projectId,
    author: memberId,
    agent: agentId.optional(),
    hlc,
    body: bodies[kind],
    sig: sig.optional(),
  });
}

// The clock's member must be the author, for every event. zod runs a
// refinement even when the hlc regex already failed; that issue is reported,
// so the check stops there.
function clockMemberIsAuthor(
  event: { hlc: string; author: string },
  context: z.core.$RefinementCtx,
): void {
  if (HLC_PATTERN.test(event.hlc) && parseHlc(event.hlc).member !== event.author) {
    context.addIssue({
      code: "custom",
      path: ["hlc"],
      message: "the clock's member id must be the event's author",
    });
  }
}

/**
 * The zod schema of a valid event of a version and kind this code knows.
 * Not part of the package's exports, so zod's types stay internal.
 */
export const eventSchema = z
  .discriminatedUnion("kind", [
    variant("MemberAdded"),
    variant("DeviceAdded"),
    variant("DeviceRemoved"),
    variant("KeyRotated"),
    variant("FactAdded"),
    variant("DecisionMade"),
    variant("WorkItemOpened"),
    variant("WorkItemClosed"),
    variant("TaskCreated"),
    variant("TaskStatusChanged"),
    variant("Claimed"),
    variant("Released"),
    variant("HandedOff"),
    variant("Retracted"),
    variant("WorkItemRenamed"),
    variant("TaskRenamed"),
    variant("TemplateChosen"),
    variant("SourceItemSeen"),
    variant("UpdateProposed"),
    variant("UpdateDecided"),
    variant("UpdateSent"),
    variant("SkillShared"),
    variant("McpServerShared"),
    variant("SetupRemoved"),
    variant("DecisionReaffirmed"),
  ])
  .superRefine((event, context) => {
    clockMemberIsAuthor(event, context);
    if (!HLC_PATTERN.test(event.hlc)) {
      return;
    }
    if (
      event.kind === "FactAdded" &&
      event.body.section !== undefined &&
      event.body.workItem === undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["body", "section"],
        message: "a section needs a work item",
      });
    }
    if (
      event.kind === "MemberAdded" &&
      event.body.invite !== undefined &&
      (event.body.device === undefined || event.body.member !== event.author)
    ) {
      context.addIssue({
        code: "custom",
        path: ["body", "invite"],
        message: "an invite-signed MemberAdded adds its own author, with a device",
      });
    }
    if (event.kind === "DeviceAdded" && event.body.member !== event.author) {
      context.addIssue({
        code: "custom",
        path: ["body", "member"],
        message: "a device is added by its own member",
      });
    }
    if (
      event.kind === "KeyRotated" &&
      (event.body.rotation.epoch !== event.body.epoch ||
        event.body.rotation.keyId !== event.body.keyId ||
        event.body.manifest.epoch !== event.body.epoch ||
        event.body.manifest.keyId !== event.body.keyId)
    ) {
      context.addIssue({
        code: "custom",
        path: ["body"],
        message: "the rotation and manifest must name the event's epoch and key ID",
      });
    }
    if (event.kind === "SourceItemSeen") {
      const { system, url } = event.body;
      if (
        isWebSourceSystem(system)
          ? url === undefined || !urlIsOnHost(url, system)
          : url !== undefined
      ) {
        context.addIssue({
          code: "custom",
          path: ["body", "url"],
          message: isWebSourceSystem(system)
            ? "must be an https URL on the system's own host"
            : "a folder item has no url",
        });
      }
      if (system === "folder" && event.body.type !== "doc") {
        context.addIssue({
          code: "custom",
          path: ["body", "type"],
          message: "a folder item is a doc",
        });
      }
    }
    if (event.kind === "UpdateProposed") {
      updateChangeIssues(event.body.system, event.body.change, context);
      // A base after the event would make every later version look older.
      if (Date.parse(event.body.baseUpdatedAt) > parseHlc(event.hlc).ms + MAX_CLOCK_DRIFT_MS) {
        context.addIssue({
          code: "custom",
          path: ["body", "baseUpdatedAt"],
          message: "must not be later than the event's own time",
        });
      }
    }
    // A person decides: an agent's decision is refused, so no prompt can
    // make an agent approve what it proposed.
    if (
      (event.kind === "UpdateDecided" || event.kind === "UpdateSent") &&
      event.agent !== undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["agent"],
        message:
          event.kind === "UpdateDecided"
            ? "a person decides a proposed update, not an agent"
            : "a device records a send, not an agent",
      });
    }
    // A person shares setup: an agent may only propose a skill
    // (`propose_skill`), so no prompt can make an agent share instructions
    // or a command for every teammate's agents.
    if (
      (event.kind === "SkillShared" ||
        event.kind === "McpServerShared" ||
        event.kind === "SetupRemoved") &&
      event.agent !== undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["agent"],
        message: "a person shares or removes setup, not an agent",
      });
    }
    // A person reaffirms a decision: an agent cannot clear its own flags.
    if (event.kind === "DecisionReaffirmed" && event.agent !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["agent"],
        message: "a person reaffirms a decision, not an agent",
      });
    }
    const madeAt = parseHlc(event.hlc).ms;
    // The latest updatedAt wins, so a version may not claim a time after the
    // event was written: one far in the future would beat every real import.
    if (
      event.kind === "SourceItemSeen" &&
      Date.parse(event.body.updatedAt) > madeAt + MAX_CLOCK_DRIFT_MS
    ) {
      context.addIssue({
        code: "custom",
        path: ["body", "updatedAt"],
        message: "must not be later than the event's own time",
      });
    }
    if (event.kind === "Claimed" && event.body.until <= madeAt) {
      context.addIssue({
        code: "custom",
        path: ["body", "until"],
        message: "a claim must end after the time it was made",
      });
    }
    if (event.kind === "Claimed" && event.body.until > madeAt + MAX_CLAIM_MS) {
      context.addIssue({
        code: "custom",
        path: ["body", "until"],
        message: "a claim can last at most 7 days",
      });
    }
    if (event.kind === "WorkItemClosed") {
      event.body.moves.forEach((move, index) => {
        if (move.to === event.body.workItem) {
          context.addIssue({
            code: "custom",
            path: ["body", "moves", index, "to"],
            message: "a task cannot move into the work item being closed",
          });
        }
      });
    }
  });

// The changes one proposal may hold: GitHub's set-state or Notion's
// set-status, never both and never the other system's, and at most one
// comment.
function updateChangeIssues(
  system: WebSourceSystem,
  change: readonly { op: string }[],
  context: z.core.$RefinementCtx,
): void {
  const counts = new Map<string, number>();
  change.forEach((item, index) => {
    counts.set(item.op, (counts.get(item.op) ?? 0) + 1);
    const allowed = item.op === "comment" || item.op === UPDATE_STATE_OPS[system];
    if (!allowed) {
      context.addIssue({
        code: "custom",
        path: ["body", "change", index, "op"],
        message: `${system} takes ${UPDATE_STATE_OPS[system]} or comment`,
      });
    }
  });
  if ([...counts.values()].some((count) => count > 1)) {
    context.addIssue({
      code: "custom",
      path: ["body", "change"],
      message: "at most one state or status change and one comment",
    });
  }
}

/** The state change each system takes in a proposed update. */
export const UPDATE_STATE_OPS = {
  github: "set-state",
  notion: "set-status",
} as const satisfies Record<WebSourceSystem, string>;

// Printable ASCII with no space, percent sign, backslash, or "@": nothing for the URL parser
// to decode, and no user name.
const PLAIN_URL = /^[\x21-\x24\x26-\x3f\x41-\x5b\x5d-\x7e]+$/;

function parsedPlainHttps(value: string): URL | null {
  if (!PLAIN_URL.test(value)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === "https:" && url.port === "" && url.href === value ? url : null;
}

function isPlainHttpsUrl(value: string): boolean {
  return parsedPlainHttps(value) !== null;
}

function urlIsOnHost(value: string, system: WebSourceSystem): boolean {
  return parsedPlainHttps(value)?.hostname === SOURCE_URL_HOSTS[system];
}

// The fields every event has, whatever its version or kind. An event of a
// version or kind this code does not know must still have these, and may have
// more, which a later version defines.
const envelopeSchema = z
  .looseObject({
    v: z.int().positive(),
    kind: z.string().regex(EVENT_KIND_PATTERN, "must be an event kind"),
    project: projectId,
    author: memberId,
    agent: agentId.optional(),
    hlc,
    body: z.record(z.string(), z.unknown()),
    sig: sig.optional(),
  })
  .superRefine(clockMemberIsAuthor);

/** A valid event of a version and kind this code knows. */
export type Event = z.infer<typeof eventSchema>;

/** An event kind this code knows. */
export type EventKind = Event["kind"];

/** The event of one kind. */
export type EventOf<K extends EventKind> = Extract<Event, { kind: K }>;

/** The body of one kind of event. */
export type EventBody<K extends EventKind> = EventOf<K>["body"];

/**
 * A well-formed event of a newer version, or of a kind this code does not
 * know. The Projector stores it, so peers keep the same events, but does not
 * project it until code that knows it runs `rebuild`.
 */
export type UnknownEvent = z.infer<typeof envelopeSchema>;

/** The result of reading an event at the boundary. */
export type ReadEvent =
  | { known: true; event: Event }
  | { known: false; event: UnknownEvent; reason: string };

/** One problem found in an event: the dotted path of the field and what is wrong. */
export type EventIssue = { path: string; message: string };

/** Thrown when an event is invalid. The message names every wrong field. */
export class EventValidationError extends Error {
  override readonly name = "EventValidationError";
  readonly issues: readonly EventIssue[];

  constructor(issues: readonly EventIssue[]) {
    super(
      `invalid event: ${issues.map((issue) => `${issue.path || "(event)"}: ${issue.message}`).join("; ")}`,
    );
    this.issues = issues;
  }
}

function issuesOf(error: ZodError): EventIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    message: issue.code === "unrecognized_keys" ? UNKNOWN_FIELD_MESSAGE : issue.message,
  }));
}

/**
 * Reads an event at the boundary. An event of this code's version and a kind
 * it knows is validated strictly and returned as `known`. A well-formed event
 * of a newer version or an unknown kind is returned as not `known`, with the
 * reason. Anything else throws EventValidationError, whose message names
 * fields, never their values or names from the input, so it is safe to log.
 * The event is returned unchanged.
 */
export function readEvent(input: unknown): ReadEvent {
  // Before anything recursive (zod, canonical JSON) walks it, so a deep value
  // cannot overflow the stack, and no event deeper than crypto opens is
  // ever sealed.
  if (nestsDeeperThan(input, MAX_JSON_DEPTH)) {
    throw new EventValidationError([
      { path: "", message: `the event nests deeper than ${MAX_JSON_DEPTH} levels` },
    ]);
  }
  const envelope = envelopeSchema.safeParse(input);
  if (!envelope.success) {
    throw new EventValidationError(issuesOf(envelope.error));
  }
  const { v, kind } = envelope.data;
  const unknownReason =
    v > EVENT_SCHEMA_VERSION
      ? `schema version ${v} is newer than this code`
      : (EVENT_KINDS as readonly string[]).includes(kind)
        ? undefined
        : `event kind ${kind} is unknown to this code`;
  if (unknownReason !== undefined) {
    checkLength(envelope.data);
    return { known: false, event: envelope.data, reason: unknownReason };
  }
  const result = eventSchema.safeParse(input);
  if (!result.success) {
    throw new EventValidationError(issuesOf(result.error));
  }
  checkLength(result.data);
  return { known: true, event: result.data };
}

/**
 * Validates an event of this code's version and a kind it knows. Returns the
 * event unchanged, or throws EventValidationError.
 */
export function parseEvent(input: unknown): Event {
  const read = readEvent(input);
  if (!read.known) {
    throw new EventValidationError([{ path: "", message: read.reason }]);
  }
  return read.event;
}

// Whether a value nests objects and arrays more than `max` levels deep, the
// way JSON text counts brackets. One pass with a stack, no recursion, and each
// object is walked again only from a deeper level, so shared references
// cannot make it slow.
function nestsDeeperThan(value: unknown, max: number): boolean {
  const deepestSeen = new Map<object, number>();
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length > 0) {
    const [item, depth] = stack.pop() as [unknown, number];
    if (typeof item !== "object" || item === null) {
      continue;
    }
    if (depth > max) {
      return true;
    }
    if ((deepestSeen.get(item) ?? 0) >= depth) {
      continue;
    }
    deepestSeen.set(item, depth);
    for (const child of Array.isArray(item) ? item : Object.values(item)) {
      stack.push([child, depth + 1]);
    }
  }
  return false;
}

function checkLength(event: UnknownEvent): void {
  let text: string;
  try {
    text = eventIdText(event);
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      throw new EventValidationError([{ path: "", message: error.message }]);
    }
    throw error;
  }
  if (text.length > MAX_EVENT_LENGTH) {
    throw new EventValidationError([
      { path: "", message: `the event is longer than ${MAX_EVENT_LENGTH} characters` },
    ]);
  }
}

/** The text an event ID hashes: the canonical JSON of the event without `sig`. */
export function eventIdText(event: Event | UnknownEvent): string {
  const { sig: _sig, ...signed } = event;
  return canonicalJson(signed);
}

/** The event's ID: SHA-256 of its canonical JSON with `sig` left out, as lowercase hex. */
export function eventId(event: Event | UnknownEvent): Promise<string> {
  return sha256Hex(eventIdText(event));
}

/** Orders events by clock, and breaks ties between equal clocks by event ID. */
export function compareEventOrder(
  a: { hlc: string; id: string },
  b: { hlc: string; id: string },
): number {
  return compareHlc(a.hlc, b.hlc) || compareCodeUnits(a.id, b.id);
}
