// The landing page (LLD-09, HLD section 20 "What judges do"): the pitch, the
// video, "Try Commons", how it works, and where each judging criterion is
// shown. It is a plain page: it starts no worker and opens no store.

import { links, type ProjectTab } from "../app/router";
import { Mark } from "../app/ui/Mark";
import { APP_PATH, NEW_PROJECT_HASH } from "../shared/routes";
import { SAMPLE_ID } from "../shared/sample";
import { LICENSES_PATH } from "../shared/site";
import { HEADLINE, PITCH, README_URL, REPO_URL, VIDEO_EMBED_URL } from "./config";
import styles from "./landing.module.css";

/** A screen of the sample project in the app, through the app's own links. */
export function sampleUrl(tab: ProjectTab = "brief"): string {
  return `${APP_PATH}${links.tab(SAMPLE_ID, tab)}`;
}

/** "Try the sample": the app, opened on the sample project's brief. */
export const TRY_URL = sampleUrl();

/** "Start a project": the app, with the new-project dialog open. */
export const START_URL = `${APP_PATH}${NEW_PROJECT_HASH}`;

/** The scenes of the video, from HLD section 20 "Video", shown until it is recorded. */
export const VIDEO_SCENES = [
  "Claude Code and Codex on one laptop redo each other's work, until they share one memory.",
  "A new project, and an invite link for a teammate.",
  "A decision on Dec 3, replaced on Dec 4 with the reason.",
  "A teammate works offline, and everything merges on reconnect, with an offline conflict flagged for a person.",
  "A new teammate asks why, and rewinds to what the team knew on Dec 3.",
];

const HOW = [
  {
    title: "A graph you can ask why",
    text: 'Relate, the graph database, runs inside the page through WebAssembly. A decision supersedes the one before it and rests on facts that name their sources, so "why did we switch?" is a walk along those links, with dates and authors.',
  },
  {
    title: "Sync that no server can read",
    text: "Every change is an event, signed on your device and encrypted with the project's key. A small relay passes the sealed envelopes along and holds nothing it can read. Work offline, and both sides merge when you reconnect.",
  },
  {
    title: "Keys that stay with you",
    text: "Your device's keys are made in your browser and kept encrypted there. An invite link's secret travels in the part of the address that browsers never send to a server. There is no account to create.",
  },
  {
    title: "Any agent, one memory",
    text: "On your machine, Claude Code, Codex, and any other MCP agent connect through the commons command, run from a clone until its npm package ships. In the browser, the built-in assistant uses your own Anthropic, OpenAI, or DeepSeek key, or a model on your computer through Ollama, and its plan and memory actions show live.",
  },
];

const CRITERIA: {
  name: string;
  points: number;
  where: string;
  link: { href: string; label: string };
}[] = [
  {
    name: "Relate and connected context",
    points: 30,
    where:
      'On the sample\'s brief, ask "Why did we switch to Stripe invoices?" Vector search finds the decision, and a traversal follows SUPERSEDES and BASED_ON back to the facts and their sources, in your browser. Then open the Time tab and drag the slider to Dec 3.',
    link: { href: TRY_URL, label: "Ask the sample project" },
  },
  {
    name: "Functionality and completeness",
    points: 25,
    where:
      "Start a project of your own, make an invite link in its Settings, and open the link in a private window while the first window stays open on the project: the first window lets the teammate in. Pause sync, change both sides, and resume. Export the project, and import the file in the window that joined to merge it. The sample stays in this browser, so try sync on your own project.",
    link: { href: START_URL, label: "Start a project" },
  },
  {
    name: "Usefulness",
    points: 20,
    where:
      "Two weeks of a team and its agents in one memory: work items, claims, handoffs, and a decision that replaced another, with why.",
    link: { href: sampleUrl("work"), label: "See the sample's work" },
  },
  {
    name: "Documentation and reproducibility",
    points: 15,
    where:
      "The README covers setup from the browser or a clone, and its limits. The repo commits the sample as a single-file Relate store, data/billing-rewrite.rl, which Relate's Node.js build opens.",
    link: { href: README_URL, label: "Read the README" },
  },
  {
    name: "Creativity",
    points: 10,
    where:
      "One memory for people and agents from any vendor, that works offline, rewinds to any hour, and keeps the database and search in the page. On the Agent tab, play the recorded example, or start the built-in assistant with your own key.",
    link: { href: sampleUrl("agent"), label: "Open the Agent tab" },
  },
];

function Video() {
  if (VIDEO_EMBED_URL !== null) {
    return (
      <div className={styles.frame}>
        {/* The video host needs to know which site embeds it, so this one frame
            sends the site's origin (never a path), where the rest of the site
            sends no referrer. The sandbox keeps the frame from navigating
            this page. */}
        <iframe
          className={styles.player}
          src={VIDEO_EMBED_URL}
          title="Commons in two minutes"
          allow="encrypted-media; picture-in-picture; fullscreen"
          sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
          referrerPolicy="strict-origin-when-cross-origin"
          loading="lazy"
        />
      </div>
    );
  }
  return (
    <div className={`${styles.frame} ${styles.placeholder}`}>
      <div className={styles.placeholderInner}>
        <p className={styles.placeholderTitle}>The two-minute video is coming soon. It shows:</p>
        <ol className={styles.scenes}>
          {VIDEO_SCENES.map((scene) => (
            <li key={scene}>{scene}</li>
          ))}
        </ol>
        <p className={styles.placeholderNote}>
          Until then, the sample project shows the decision chain and the time slider. Start a
          project of your own to try invites and offline merging.
        </p>
      </div>
    </div>
  );
}

/** The whole landing page. */
export function Landing() {
  return (
    <div className={styles.page}>
      <header className={styles.top}>
        <a className={styles.wordmark} href="/">
          <Mark />
          Commons
        </a>
        <nav className={styles.nav} aria-label="Site">
          <a className={styles.navLink} href={REPO_URL}>
            GitHub
          </a>
          <a className={styles.outline} href={TRY_URL}>
            Try Commons
          </a>
        </nav>
      </header>

      <main>
        <section className={styles.hero} aria-labelledby="pitch">
          <h1 id="pitch" className={styles.headline}>
            {HEADLINE}
          </h1>
          <p className={styles.pitch}>{PITCH}</p>
          <p className={styles.lede}>
            It runs in your browser. Nothing to install, no sign-up, and a sample project with two
            weeks of a team's history to explore and change.
          </p>
          <div className={styles.actions}>
            <a className={styles.button} href={TRY_URL}>
              Try the sample
            </a>
            <a className={styles.quiet} href={START_URL}>
              Start a project
            </a>
            {VIDEO_EMBED_URL === null ? null : (
              <a className={styles.quiet} href="#video">
                Watch the video
              </a>
            )}
          </div>
          <p className={styles.actionsNote}>
            Start a project opens a new, empty one in this browser. Ask the built-in assistant to
            work in it with your own Anthropic, OpenAI, or DeepSeek key, or Ollama on your computer,
            or invite a teammate. Claude Code and Codex connect from a clone of the repo.
          </p>
        </section>

        <section id="video" className={styles.section} aria-labelledby="video-title">
          <h2 id="video-title" className={styles.heading}>
            {VIDEO_EMBED_URL === null ? "What the video shows" : "Commons in two minutes"}
          </h2>
          <Video />
        </section>

        <section className={styles.section} aria-labelledby="how-title">
          <h2 id="how-title" className={styles.heading}>
            How it works
          </h2>
          <ul className={styles.how}>
            {HOW.map((item) => (
              <li key={item.title} className={styles.howItem}>
                <h3 className={styles.howTitle}>{item.title}</h3>
                <p className={styles.howText}>{item.text}</p>
              </li>
            ))}
          </ul>
        </section>

        <section className={styles.section} aria-labelledby="judges-title">
          <h2 id="judges-title" className={styles.heading}>
            For judges
          </h2>
          <p className={styles.sectionLede}>
            Where each of the five judging criteria shows, in about ten minutes and with no setup.
          </p>
          <ol className={styles.criteria}>
            {CRITERIA.map((criterion) => (
              <li key={criterion.name} className={styles.criterion}>
                <div className={styles.criterionHead}>
                  <h3 className={styles.criterionName}>{criterion.name}</h3>
                  <span className={styles.points}>{criterion.points} points</span>
                </div>
                <p className={styles.criterionText}>{criterion.where}</p>
                <a className={styles.criterionLink} href={criterion.link.href}>
                  {criterion.link.label}
                </a>
              </li>
            ))}
          </ol>
        </section>
      </main>

      <footer className={styles.footer}>
        <p>
          Commons is open source under Apache-2.0. It is a beta: its external security audit hasn't
          happened yet.
        </p>
        <nav className={styles.footerLinks} aria-label="More">
          <a href={REPO_URL}>Source on GitHub</a>
          <a href={LICENSES_PATH}>Third-party licenses</a>
          <a href={APP_PATH}>The app</a>
        </nav>
      </footer>
    </div>
  );
}
