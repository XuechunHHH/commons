// The why chain: from the decision $head back along SUPERSEDES (up to 50 hops, MAX_CHAIN_HOPS) to the
// first decision it replaced, with the facts and imported items each step was BASED_ON. Parameters: $head.
MATCH p = (head:Decision {id: $head})-[:SUPERSEDES*0..50]->(d:Decision)
WHERE (d.author IS NOT NULL AND d.retracted IS NULL)
WITH d, min(length(p)) AS hop
RETURN hop, d.id AS id, d.choice AS choice, d.reason AS reason, d.author AS author, d.at AS at,
size([(d)<-[:SUPERSEDES]-(n:Decision) WHERE (n.author IS NOT NULL AND n.retracted IS NULL) | n.id]) = 0 AS current,
[(d)-[:BASED_ON]->(f:Fact) WHERE (f.author IS NOT NULL AND f.retracted IS NULL) |
{id: f.id, text: f.text, scope: f.scope,
sources: [(f)-[:SOURCED_FROM]->(s:Source) | {kind: s.kind, ref: s.ref}]}] AS facts,
[(d)-[:BASED_ON]->(i:SourceItem) WHERE (i.author IS NOT NULL AND i.retracted IS NULL) |
{id: i.id, system: i.system, externalId: i.externalId, title: i.title, status: i.status, url: i.url}] AS items
ORDER BY hop, id
