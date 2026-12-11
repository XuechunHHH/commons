// The landing page (LLD-09, HLD section 20 "What judges do"; LLD-14 for the
// context-integrity copy): the pitch, a real screen of the sample, the video
// once it exists, what Commons checks, how it works, the layers it is built
// from, and where each judging criterion shows. The copy is short on purpose: no
// sentence over about 12 words, one idea per block. It is a plain page: it
// starts no worker and opens no store.

import { links, type ProjectTab } from "../app/router";
import { Mark } from "../app/ui/Mark";
import { APP_PATH, NEW_PROJECT_HASH } from "../shared/routes";
import { SAMPLE_ID } from "../shared/sample";
import { LICENSES_PATH } from "../shared/site";
import {
  HEADLINE,
  HERO_IMAGE,
  HERO_IMAGE_SIZE,
  PITCH,
  README_URL,
  REPO_URL,
  VIDEO_EMBED_URL,
} from "./config";
import styles from "./landing.module.css";
import { linkTarget } from "./links";

/** A screen of the sample project in the app, through the app's own links. */
export function sampleUrl(tab: ProjectTab = "brief"): string {
  return `${APP_PATH}${links.tab(SAMPLE_ID, tab)}`;
}

/** "Try the sample": the app, opened on the sample project's brief. */
export const TRY_URL = sampleUrl();

/** "Start a project": the app, with the new-project dialog open. */
export const START_URL = `${APP_PATH}${NEW_PROJECT_HASH}`;

/** What Commons is, and what it is not (owner decision, Dec 10 2026): one row per pair. */
export const IS_AND_IS_NOT: { is: string; isNot: string }[] = [
  {
    is: "Context integrity: every fact has a source, every decision has evidence.",
    isNot: "Another memory or retrieval layer.",
  },
  {
    is: "A Relate graph that says why, and whether it still holds.",
    isNot: "A vector dump that returns similar text.",
  },
  {
    is: "Yours. No account. The relay sees only ciphertext.",
    isNot: "A hosted service that reads your project.",
  },
];

/** The problem, one short line each. */
export const PROBLEM = [
  "Your agents remember what they learned.",
  "Then a source changes, and the memory doesn't.",
  "The next agent acts on what stopped being true.",
];

/** What `check` flags on a current decision (LLD-14): one tag and one line each. */
export const CHECKS = [
  { tag: "Changed", text: "Its evidence or source changed after the decision." },
  { tag: "Contradicted", text: "A newer fact contradicts a fact it rests on." },
  { tag: "No evidence", text: "Nothing backs the decision." },
  { tag: "Agent-only", text: "Its only sources are agents, with no file, URL, or item." },
];

/** What `check` does not claim, under the four rules. */
export const CHECKS_SCOPE = "Commons checks provenance and consistency, not truth.";

/** How it works: three numbered steps. */
export const STEPS = [
  {
    title: "Connect your agents",
    text: "Agents write to one memory. GitHub and Notion are read in.",
  },
  {
    title: "Commons checks every decision",
    text: "It tests each one against its sources and newer facts.",
  },
  {
    title: "Act on what still holds",
    text: "A person resolves each flag with a new decision.",
  },
];

/** What agents get from the graph, under How it works. */
export const AGENTS_ASK = "Agents call the MCP tool check before they act.";

/** How the memory works: stored, retrieved, and queried, one line each. */
export const MEMORY = [
  { title: "Stored", text: "Signed events, projected into a Relate graph." },
  { title: "Retrieved", text: "A text match or vector search, then a traversal." },
  { title: "Queried", text: "The why and check tools are each one graph query." },
];

/** Built end to end: one line per layer. */
export const LAYERS = [
  { layer: "Graph core", text: "Decisions, facts, tasks, and sources on Relate." },
  { layer: "Validation", text: "check runs four rules over the graph." },
  { layer: "Workspace", text: "The web app: Brief, Board, Updates, Decisions, and Time." },
  { layer: "CLI", text: "The commons command, with launchers for 13 ACP agents." },
  { layer: "MCP", text: "14 tools and shared skills for any MCP agent." },
  { layer: "Sources", text: "GitHub and Notion in, approved updates back." },
  { layer: "Sync", text: "End-to-end encrypted, with no account." },
];

/** What comes next (owner decision): no pricing. */
export const ROADMAP = "Next: more sources, then Commons for teams.";

/** What connects to a project's memory. Text only, no third-party logos. */
export const WORKS_WITH = [
  "Claude Code",
  "Codex",
  "Kiro",
  "Gemini CLI",
  "Other ACP agents",
  "Any MCP agent",
  "GitHub",
  "Notion",
];

/** Private by design: three facts. */
export const PRIVATE = [
  { title: "No account", text: "Open the page and start." },
  {
    title: "End-to-end encrypted",
    text: "The relay can't read your project. It sees project, member, device, and event IDs, device and invite keys, IP addresses, event sizes, and arrival times.",
  },
  { title: "Works offline", text: "Changes merge when you reconnect." },
];

/** Under the private facts: where the optional built-in assistant sends data. */
export const ASSISTANT_NOTE = "The assistant sends data only to the provider you pick.";

/** One row per judging criterion: one action, and the button that starts it. */
export const CRITERIA: {
  name: string;
  points: number;
  action: string;
  link: { href: string; label: string };
}[] = [
  {
    name: "Relate and connected context",
    points: 30,
    action: 'Ask "Why did we switch to Stripe invoices?"',
    link: { href: TRY_URL, label: "Ask the sample" },
  },
  {
    name: "Functionality and completeness",
    points: 25,
    action: "Start a project. Open its invite link in a private window.",
    link: { href: START_URL, label: "Start a project" },
  },
  {
    // check after #82 merges: the sample's Brief shows "To check: 1".
    name: "Usefulness",
    points: 20,
    action: "Open the decision under To check. Its source changed.",
    link: { href: TRY_URL, label: "Open To check" },
  },
  {
    name: "Documentation and reproducibility",
    points: 15,
    action: "Run it from a clone with the README.",
    link: { href: README_URL, label: "Read the README" },
  },
  {
    name: "Creativity",
    points: 10,
    action: "Play a recorded agent session.",
    link: { href: sampleUrl("agent"), label: "Open the Agent tab" },
  },
];

function Video({ url }: { url: string }) {
  return (
    <section id="video" className={styles.section} aria-labelledby="video-title">
      <h2 id="video-title" className={styles.heading}>
        Commons in two minutes
      </h2>
      <div className={styles.frame}>
        {/* The video host needs to know which site embeds it, so this one frame
            sends the site's origin (never a path), where the rest of the site
            sends no referrer. The sandbox keeps the frame from navigating
            this page. */}
        <iframe
          className={styles.player}
          src={url}
          title="Commons in two minutes"
          allow="encrypted-media; picture-in-picture; fullscreen"
          sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
          referrerPolicy="strict-origin-when-cross-origin"
          loading="lazy"
        />
      </div>
    </section>
  );
}

/** The whole landing page. */
export function Landing() {
  return (
    <div className={styles.page}>
      <header className={styles.top}>
        <a className={styles.wordmark} href="/" {...linkTarget("/")}>
          <Mark />
          Commons
        </a>
        <nav className={styles.nav} aria-label="Site">
          <a className={styles.navLink} href={REPO_URL} {...linkTarget(REPO_URL)}>
            GitHub
          </a>
          <a className={styles.outline} href={TRY_URL} {...linkTarget(TRY_URL)}>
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
          <div className={styles.actions}>
            <a className={styles.button} href={TRY_URL} {...linkTarget(TRY_URL)}>
              Try the sample
            </a>
            <a className={styles.quiet} href={START_URL} {...linkTarget(START_URL)}>
              Start a project
            </a>
            {VIDEO_EMBED_URL === null ? null : (
              <a className={styles.quiet} href="#video" {...linkTarget("#video")}>
                Watch the video
              </a>
            )}
          </div>
        </section>

        <figure className={styles.shot}>
          <img
            className={styles.shotImage}
            src={HERO_IMAGE}
            width={HERO_IMAGE_SIZE.width}
            height={HERO_IMAGE_SIZE.height}
            alt={'The sample\'s answer to "Why did we switch to Stripe invoices?"'}
          />
          <figcaption className={styles.caption}>The sample project, asked why.</figcaption>
        </figure>

        {VIDEO_EMBED_URL === null ? null : <Video url={VIDEO_EMBED_URL} />}

        <section className={styles.section} aria-labelledby="is-title">
          <h2 id="is-title" className={styles.heading}>
            What Commons is
          </h2>
          <table className={styles.criteria}>
            <thead>
              <tr>
                <th scope="col">Commons is</th>
                <th scope="col">Commons is not</th>
              </tr>
            </thead>
            <tbody>
              {IS_AND_IS_NOT.map((row) => (
                <tr key={row.is}>
                  <td>{row.is}</td>
                  <td>{row.isNot}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className={styles.section} aria-labelledby="problem-title">
          <h2 id="problem-title" className={styles.label}>
            The problem
          </h2>
          <ul className={styles.problem}>
            {PROBLEM.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </section>

        <section className={styles.section} aria-labelledby="checks-title">
          <h2 id="checks-title" className={styles.heading}>
            What Commons checks
          </h2>
          <ul className={`${styles.facts} ${styles.checks}`}>
            {CHECKS.map((check) => (
              <li key={check.tag} className={styles.fact}>
                <h3 className={styles.factTitle}>{check.tag}</h3>
                <p className={styles.factText}>{check.text}</p>
              </li>
            ))}
          </ul>
          <p className={styles.note}>{CHECKS_SCOPE}</p>
        </section>

        <section className={styles.section} aria-labelledby="how-title">
          <h2 id="how-title" className={styles.heading}>
            How it works
          </h2>
          <ol className={styles.steps}>
            {STEPS.map((step, index) => (
              <li key={step.title} className={styles.step}>
                <span className={styles.stepNumber} aria-hidden="true">
                  {index + 1}
                </span>
                <h3 className={styles.stepTitle}>{step.title}</h3>
                <p className={styles.stepText}>{step.text}</p>
              </li>
            ))}
          </ol>
          <p className={styles.note}>{AGENTS_ASK}</p>
        </section>

        <section className={styles.section} aria-labelledby="memory-title">
          <h2 id="memory-title" className={styles.heading}>
            How the memory works
          </h2>
          <ul className={styles.facts}>
            {MEMORY.map((item) => (
              <li key={item.title} className={styles.fact}>
                <h3 className={styles.factTitle}>{item.title}</h3>
                <p className={styles.factText}>{item.text}</p>
              </li>
            ))}
          </ul>
        </section>

        <section className={styles.section} aria-labelledby="built-title">
          <h2 id="built-title" className={styles.heading}>
            Built end to end
          </h2>
          <table className={styles.criteria}>
            <thead>
              <tr>
                <th scope="col">Layer</th>
                <th scope="col">What it is</th>
              </tr>
            </thead>
            <tbody>
              {LAYERS.map((row) => (
                <tr key={row.layer}>
                  <th scope="row" className={styles.criterionName}>
                    {row.layer}
                  </th>
                  <td className={styles.criterionAction}>{row.text}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className={styles.section} aria-labelledby="with-title">
          <h2 id="with-title" className={styles.heading}>
            Works with
          </h2>
          <ul className={styles.chips}>
            {WORKS_WITH.map((name) => (
              <li key={name} className={styles.chip}>
                {name}
              </li>
            ))}
          </ul>
          <p className={styles.note}>Built on Relate. It runs in your browser with WebAssembly.</p>
          <p className={styles.note}>
            Terminal agents run from a clone until the first npm release of the CLI.
          </p>
          <p className={styles.note}>{ROADMAP}</p>
        </section>

        <section className={styles.section} aria-labelledby="private-title">
          <h2 id="private-title" className={styles.heading}>
            Private by design
          </h2>
          <ul className={styles.facts}>
            {PRIVATE.map((fact) => (
              <li key={fact.title} className={styles.fact}>
                <h3 className={styles.factTitle}>{fact.title}</h3>
                <p className={styles.factText}>{fact.text}</p>
              </li>
            ))}
          </ul>
          <p className={styles.note}>{ASSISTANT_NOTE}</p>
        </section>

        <section className={styles.section} aria-labelledby="judges-title">
          <h2 id="judges-title" className={styles.heading}>
            For judges
          </h2>
          <p className={styles.sectionLede}>About ten minutes. Nothing to install.</p>
          <table className={styles.criteria}>
            <thead>
              <tr>
                <th scope="col">Criterion</th>
                <th scope="col">Points</th>
                <th scope="col">Try this</th>
                <th scope="col">
                  <span className={styles.hidden}>Start</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {CRITERIA.map((criterion) => (
                <tr key={criterion.name}>
                  <th scope="row" className={styles.criterionName}>
                    {criterion.name}
                  </th>
                  <td className={styles.points}>{criterion.points}</td>
                  <td className={styles.criterionAction}>{criterion.action}</td>
                  <td className={styles.criterionCell}>
                    <a
                      className={styles.criterionLink}
                      href={criterion.link.href}
                      {...linkTarget(criterion.link.href)}
                    >
                      {criterion.link.label}
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </main>

      <footer className={styles.footer}>
        <p>Open source, Apache-2.0. A beta, not yet audited.</p>
        <nav className={styles.footerLinks} aria-label="More">
          <a href={REPO_URL} {...linkTarget(REPO_URL)}>
            Source on GitHub
          </a>
          <a href={LICENSES_PATH} {...linkTarget(LICENSES_PATH)}>
            Third-party licenses
          </a>
          <a href={APP_PATH} {...linkTarget(APP_PATH)}>
            The app
          </a>
        </nav>
      </footer>
    </div>
  );
}
