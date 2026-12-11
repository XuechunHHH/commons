// Every visible task with the visible work item that HAS it, for the board. Parameters: none.
MATCH (t:Task) WHERE (t.author IS NOT NULL AND t.retracted IS NULL)
RETURN t.id AS id, t.title AS title, t.status AS status, t.statusNote AS statusNote,
t.author AS author, t.at AS at, t.hlc AS hlc, t.statusEvent AS statusEvent,
coalesce(t.titleEvent, t.id) AS titleEvent,
[(w:WorkItem)-[:HAS]->(t) WHERE (w.author IS NOT NULL AND w.retracted IS NULL) | w.id] AS workItems,
[(t)-[:SOURCED_FROM]->(s:Source) | {kind: s.kind, ref: s.ref}] AS sources
