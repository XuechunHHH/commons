// Every visible decision with what it supersedes, whether it is current, its work item, and the facts
// and imported items it is BASED_ON. Parameters: none.
MATCH (d:Decision) WHERE (d.author IS NOT NULL AND d.retracted IS NULL)
RETURN d.id AS id, d.choice AS choice, d.reason AS reason, d.author AS author, d.at AS at,
d.hlc AS hlc,
[(d)-[:SUPERSEDES]->(old:Decision) WHERE (old.author IS NOT NULL AND old.retracted IS NULL) | old.id] AS supersedes,
NOT EXISTS { MATCH (d)<-[:SUPERSEDES]-(newest:Decision) WHERE (newest.author IS NOT NULL AND newest.retracted IS NULL) } AS current,
[(w:WorkItem)-[:DECIDED]->(d) WHERE (w.author IS NOT NULL AND w.retracted IS NULL) | w.id] AS workItems,
[(d)-[:BASED_ON]->(f:Fact) WHERE (f.author IS NOT NULL AND f.retracted IS NULL) | f.id] AS basedOn,
[(d)-[:BASED_ON]->(i:SourceItem) WHERE (i.author IS NOT NULL AND i.retracted IS NULL) | i.id] AS basedOnSources,
[(d)-[:SOURCED_FROM]->(s:Source) | {kind: s.kind, ref: s.ref}] AS sources
