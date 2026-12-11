// The made-up GitHub owner and Notion IDs of the sample project, "Billing
// rewrite". The sample's story is built from these, and every sender
// refuses an update to them on the real API, because no one in the story
// owns them: the GitHub name is free for anyone to register, and a copy of
// the sample is a real project that a daemon with a Notion token could send
// from. A test that points a sender at its own fake API origin still sends.

/** The GitHub owner of the sample's made-up repo. */
export const SAMPLE_GITHUB_OWNER = "commons-sample";

/** The made-up Notion database and rows of the sample, as dashed lowercase UUIDs. */
export const SAMPLE_NOTION_IDS = {
  database: "6f1c2a9e-4b7d-4e2a-9c3f-1d8e5b0a7c21",
  fieldList: "a3d4e5f6-0718-4293-8a4b-5c6d7e8f9012",
  signOff: "e7182930-4b5c-46d7-8e8f-901234567890",
  tellFinance: "b4e5f607-1829-43a4-9b5c-6d7e8f901234",
} as const;

/** What a sender says when it refuses an update to a sample item. */
export const SAMPLE_ITEM_REFUSAL =
  "This item comes from the sample. Commons doesn't send updates for it.";

const SAMPLE_NOTION = new Set<string>(
  Object.values(SAMPLE_NOTION_IDS).map((id) => id.replaceAll("-", "")),
);

/** Whether a GitHub repo owner is the sample's made-up one. GitHub names ignore case. */
export function isSampleGitHubOwner(owner: string): boolean {
  return owner.toLowerCase() === SAMPLE_GITHUB_OWNER;
}

/** Whether a Notion ID, dashed or not, is one of the sample's made-up ones. */
export function isSampleNotionId(id: string): boolean {
  return SAMPLE_NOTION.has(id.toLowerCase().replaceAll("-", ""));
}
