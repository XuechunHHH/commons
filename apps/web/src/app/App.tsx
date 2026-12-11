// The app: connects to the worker, then shows the screen for the route.

import { useEffect, useState } from "react";
import type { Hello } from "../shared/protocol";
import { ClientProvider, useNotices } from "./api";
import type { Client } from "./client";
import { href, links, useRoute } from "./router";
import { Shell } from "./Shell";
import { Agent } from "./screens/Agent";
import { Board, Milestones } from "./screens/Board";
import { Brief } from "./screens/Brief";
import { Check } from "./screens/Check";
import { Decision, Decisions } from "./screens/Decisions";
import { Home } from "./screens/Home";
import { Join } from "./screens/Join";
import { ProjectLayout } from "./screens/ProjectLayout";
import { Settings } from "./screens/Settings";
import { Time } from "./screens/Time";
import { Updates } from "./screens/Updates";
import { Work } from "./screens/Work";
import { ButtonLink, Empty, Note, Skeleton } from "./ui/ui";

function Screens() {
  const route = useRoute();
  // A query, such as the board's filters or its open item, is not a new
  // screen, so only a change of screen scrolls back to the top.
  const screen = href(route);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll to the top whenever the screen changes
  useEffect(() => {
    window.scrollTo?.({ top: 0 });
  }, [screen]);
  switch (route.name) {
    case "home":
      return <Home startCreating={route.create === true} />;
    case "join":
      return <Join />;
    case "decision":
      return (
        <ProjectLayout project={route.project} tab="decisions">
          <Decision project={route.project} id={route.id} />
        </ProjectLayout>
      );
    case "check":
      return (
        <ProjectLayout project={route.project} tab="brief">
          <Check project={route.project} id={route.id} />
        </ProjectLayout>
      );
    case "milestones":
      return (
        <ProjectLayout project={route.project} tab="board">
          <Milestones project={route.project} />
        </ProjectLayout>
      );
    case "project":
      return (
        <ProjectLayout project={route.project} tab={route.tab}>
          {route.tab === "brief" ? <Brief project={route.project} /> : null}
          {route.tab === "work" ? <Work project={route.project} /> : null}
          {route.tab === "board" ? <Board project={route.project} /> : null}
          {route.tab === "updates" ? <Updates project={route.project} /> : null}
          {route.tab === "decisions" ? <Decisions project={route.project} /> : null}
          {route.tab === "time" ? <Time project={route.project} /> : null}
          {route.tab === "agent" ? <Agent project={route.project} /> : null}
          {route.tab === "settings" ? <Settings project={route.project} /> : null}
        </ProjectLayout>
      );
    case "missing":
      return (
        <Shell now={Date.now()}>
          <Empty
            title="Nothing here"
            action={<ButtonLink href={links.home()}>Your projects</ButtonLink>}
          >
            That link doesn't match a screen.
          </Empty>
        </Shell>
      );
  }
}

function HelloKeeper({ onHello }: { onHello: (update: (hello: Hello) => Hello) => void }) {
  useNotices((notice) => {
    if (notice.kind === "settings") {
      onHello((hello) => ({ ...hello, sync: notice.settings }));
    }
  });
  return null;
}

/** The whole app, given a connected client. */
export function App({ client }: { client: Client }) {
  const [hello, setHello] = useState<Hello | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    client
      .call("hello", {})
      .then(setHello)
      .catch((failure: unknown) =>
        setError(failure instanceof Error ? failure.message : String(failure)),
      );
  }, [client]);
  return (
    <ClientProvider client={client} hello={hello}>
      <HelloKeeper
        onHello={(update) => setHello((current) => (current === null ? current : update(current)))}
      />
      {error !== null ? (
        <Shell now={Date.now()}>
          <Note tone="error" title="Commons couldn't start">
            {error}
          </Note>
        </Shell>
      ) : hello === null ? (
        <Shell now={Date.now()}>
          <Skeleton lines={5} label="Starting Commons in this browser" />
        </Shell>
      ) : (
        <Screens />
      )}
    </ClientProvider>
  );
}
