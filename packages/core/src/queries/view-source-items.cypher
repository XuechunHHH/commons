// Every visible imported item, with its parent (IN), the items it REFERS_TO and that refer to it, and
// the decisions and facts that rest on it. Parameters: none.
MATCH (n:SourceItem) WHERE (n.author IS NOT NULL AND n.retracted IS NULL)
RETURN n.id AS id, n.system AS system, n.externalId AS externalId, n.type AS type,
n.url AS url, n.title AS title, n.status AS status, n.state AS state,
n.updatedAt AS updatedAt, n.excerpt AS excerpt, n.fields AS fields,
n.parentExternalId AS parentExternalId, n.author AS author, n.via AS via, n.at AS at,
n.versionEvent AS versionEvent,
[(n)-[:IN]->(p:SourceItem) WHERE (p.author IS NOT NULL AND p.retracted IS NULL) | p.id] AS parents,
[(n)-[:REFERS_TO]->(o:SourceItem) WHERE (o.author IS NOT NULL AND o.retracted IS NULL) | o.id] AS links,
[(o:SourceItem)-[:REFERS_TO]->(n) WHERE (o.author IS NOT NULL AND o.retracted IS NULL) | o.id] AS referredBy,
[(d:Decision)-[:BASED_ON]->(n) WHERE (d.author IS NOT NULL AND d.retracted IS NULL) | d.id] AS decisions,
[(f:Fact)-[:SOURCE]->(n) WHERE (f.author IS NOT NULL AND f.retracted IS NULL) | f.id] AS facts
