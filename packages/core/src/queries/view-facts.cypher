// Every visible fact with its sources, ABOUT entities, the task it was LEARNED_WHILE, the facts it
// CONTRADICTS, its work item, and the imported items it cites. Parameters: none.
MATCH (f:Fact) WHERE (f.author IS NOT NULL AND f.retracted IS NULL)
RETURN f.id AS id, f.text AS text, f.author AS author, f.agent AS agent, f.at AS at,
f.scope AS scope, f.estimate AS estimate, f.section AS section, f.hlc AS hlc,
[(f)-[:SOURCED_FROM]->(s:Source) | {kind: s.kind, ref: s.ref}] AS sources,
[(f)-[:ABOUT]->(e:Entity) | e.name] AS about,
[(f)-[:LEARNED_WHILE]->(t:Task) WHERE (t.author IS NOT NULL AND t.retracted IS NULL) | t.id] AS tasks,
[(f)-[:CONTRADICTS]->(o:Fact) WHERE (o.author IS NOT NULL AND o.retracted IS NULL) | o.id] AS contradicts,
[(f)-[:PART_OF]->(w:WorkItem) WHERE (w.author IS NOT NULL AND w.retracted IS NULL) | w.id] AS workItems,
[(f)-[:SOURCE]->(s:SourceItem) WHERE (s.author IS NOT NULL AND s.retracted IS NULL) | s.id] AS sourceItems
