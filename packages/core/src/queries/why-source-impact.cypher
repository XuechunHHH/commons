// What rests on the imported item $id: decisions BASED_ON it, facts that cite it (SOURCE), and items
// that REFERS_TO it, with who superseded each decision and each fact's sources. Parameters: $id.
MATCH (i:SourceItem {id: $id})<-[r:BASED_ON|SOURCE|REFERS_TO]-(d)
WHERE (d.author IS NOT NULL AND d.retracted IS NULL)
RETURN DISTINCT type(r) AS rel, d.id AS id, d.choice AS choice, d.reason AS reason,
d.text AS text, d.scope AS scope, d.title AS title, d.system AS system,
d.externalId AS externalId, d.status AS status, d.url AS url, d.author AS author, d.at AS at,
[(d)<-[:SUPERSEDES]-(n:Decision) WHERE (n.author IS NOT NULL AND n.retracted IS NULL) | n.id] AS supersededBy,
[(d)-[:SOURCED_FROM]->(s:Source) | {kind: s.kind, ref: s.ref}] AS sources
ORDER BY at DESC, id
