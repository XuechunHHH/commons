// The landing page (LLD-09, HLD section 20 "What judges do"): the pitch, the
// video, "Try Commons", how it works, and where each judging criterion is
// shown. It is a plain page: it starts no worker and opens no store.

import {
  APP_PATH,
  LICENSES_URL,
  REPO_URL,
  SAMPLE_PROJECT,
  TRY_URL,
  VIDEO_EMBED_URL,
} from "./config";
import styles from "./landing.module.css";

/** The one-line pitch, as the README and Devpost say it. */
export const PITCH =
  "Open a URL, and your agents and your teammates' agents share one memory, live, even offline, with no account and no server reading your data.";

const sample = (tab = "") => `${APP_PATH}#/p/${SAMPLE_PROJECT}${tab === "" ? "" : `/${tab}`}`;

/** The scenes of the video, from HLD section 20 "Video", shown until it is recorded. */
export const VIDEO_SCENES = [
  "Two agents on one laptop redo each other's work, until they share one memory.",
  "A project, and an invite link for a teammate.",
  "A decision on Dec 3, replaced on Dec 4 with the reason.",
  "A teammate works offline, and everything merges on reconnect.",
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
    text: "Claude Code, Codex, and any other MCP agent connect through the commons command. The built-in assistant uses your own Anthropic or OpenAI key. Every agent's plan and memory actions show in one live view.",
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
      'On the sample\'s brief, ask "Why did we switch to Stripe invoices?" Vector search finds the decision, and a traversal follows SUPERSEDES and BASED_ON back to the facts and their sources, in your browser. Then drag the time slider to Dec 3.',
    link: { href: sample(), label: "Ask the sample project" },
  },
  {
    name: "Functionality and completeness",
    points: 25,
    where:
      "Create a project, make an invite link in Settings, and open it in a private window. Pause sync, change both sides, and resume. Export the project and import it elsewhere.",
    link: { href: APP_PATH, label: "Open your projects" },
  },
  {
    name: "Usefulness",
    points: 20,
    where:
      "Two weeks of a team and its agents in one memory: work items, claims, handoffs, and a decision that replaced another, with why.",
    link: { href: sample("work"), label: "See the sample's work" },
  },
  {
    name: "Documentation and reproducibility",
    points: 15,
    where:
      "The README covers setup and limits, and the repo commits the sample as a single-file Relate store, data/billing-rewrite.rl, that opens in any Relate install.",
    link: { href: REPO_URL, label: "Read the README" },
  },
  {
    name: "Creativity",
    points: 10,
    where:
      "One memory for people and agents from any vendor, that works offline, rewinds to any hour, and runs entirely in the page. Watch an agent work in the live view.",
    link: { href: sample("agent"), label: "Open the live view" },
  },
];

function Video() {
  if (VIDEO_EMBED_URL !== null) {
    return (
      <div className={styles.frame}>
        <iframe
          className={styles.player}
          src={VIDEO_EMBED_URL}
          title="Commons in two minutes"
          allow="encrypted-media; picture-in-picture; fullscreen"
          referrerPolicy="strict-origin-when-cross-origin"
          loading="lazy"
        />
      </div>
    );
  }
  return (
    <div className={`${styles.frame} ${styles.placeholder}`}>
      <div className={styles.placeholderInner}>
        <p className={styles.placeholderTitle}>The two-minute film is on its way.</p>
        <ol className={styles.scenes}>
          {VIDEO_SCENES.map((scene) => (
            <li key={scene}>{scene}</li>
          ))}
        </ol>
        <p className={styles.placeholderNote}>
          Until then, the sample project shows each of these for real.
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
          Commons
        </a>
        <nav className={styles.nav} aria-label="Site">
          <a className={styles.navLink} href={REPO_URL}>
            GitHub
          </a>
          <a className={`${styles.button} ${styles.small}`} href={TRY_URL}>
            Try Commons
          </a>
        </nav>
      </header>

      <main>
        <section className={styles.hero} aria-labelledby="pitch">
          <p className={styles.eyebrow}>A shared memory for people and their agents</p>
          <h1 id="pitch" className={styles.pitch}>
            {PITCH}
          </h1>
          <p className={styles.lede}>
            It runs in your browser. Nothing to install, no sign-up, and the sample project is two
            weeks of a real team's history to explore and change.
          </p>
          <div className={styles.actions}>
            <a className={styles.button} href={TRY_URL}>
              Try Commons
            </a>
            <a className={styles.quiet} href="#video">
              Watch the video
            </a>
          </div>
        </section>

        <section id="video" className={styles.section} aria-labelledby="video-title">
          <h2 id="video-title" className={styles.heading}>
            Commons in two minutes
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
          <a href={LICENSES_URL}>Third-party licenses</a>
          <a href={APP_PATH}>The app</a>
        </nav>
      </footer>
    </div>
  );
}
