// Every visible work item, with the work items it CONTINUED_IN. Parameters: none.
MATCH (w:WorkItem) WHERE (w.author IS NOT NULL AND w.retracted IS NULL)
RETURN w.id AS id, w.title AS title, w.goal AS goal, w.status AS status,
w.opened AS opened, w.closed AS closed, coalesce(w.titleEvent, w.id) AS titleEvent,
w.openedTitle AS openedTitle, w.author AS author,
[(w)-[:CONTINUED_IN]->(next:WorkItem) WHERE (next.author IS NOT NULL AND next.retracted IS NULL) | next.id] AS continuedIn,
[(w)-[:SOURCED_FROM]->(s:Source) | {kind: s.kind, ref: s.ref}] AS sources
