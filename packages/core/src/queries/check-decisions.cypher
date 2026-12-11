// The check rules (LLD-14): every current decision in scope as of $at, with what the four rules need:
// its evidence count, reaffirmations, the items and facts it rests on with their retractions and
// later versions, each fact's firsthand sources, and the later facts that contradict them.
// Parameters: $at, $decision (or null), $task (or null), $firsthand (source kinds other than "other").
MATCH (d:Decision) WHERE (d.author IS NOT NULL AND d.retracted IS NULL) AND d.at <= $at
AND ($decision IS NULL OR d.id = $decision)
AND ($task IS NULL
OR EXISTS { MATCH (w:WorkItem)-[:HAS]->(:Task {id: $task}) MATCH (w)-[:DECIDED]->(d) }
OR EXISTS { MATCH (d)-[:BASED_ON]->(:Fact)-[:LEARNED_WHILE]->(:Task {id: $task}) })
AND NOT EXISTS { MATCH (d)<-[:SUPERSEDES]-(n:Decision) WHERE (n.author IS NOT NULL AND n.retracted IS NULL) AND n.at <= $at }
RETURN d.id AS id, d.choice AS choice, d.at AS at, d.author AS author, d.agent AS agent,
COUNT { MATCH (d)-[:BASED_ON]->(x) WHERE x.author IS NOT NULL AND x.at <= $at } AS evidence,
COLLECT { MATCH (a:Reaffirmation)-[:REAFFIRMS]->(d) WHERE a.at <= $at RETURN a.at } AS reaffirmed,
[(d)-[:BASED_ON]->(i:SourceItem) |
{id: i.id, system: i.system, externalId: i.externalId, title: i.title, url: i.url,
retractions: COLLECT { MATCH (r:Retraction {target: i.id})
WHERE i.retracted IS NOT NULL AND r.at <= $at RETURN r.at },
changes: COLLECT { MATCH (v:SourceVersion {item: i.id})
WHERE v.at <= $at AND v.updatedAtMs > d.at RETURN {ms: v.updatedAtMs, at: v.at} }}] AS items,
[(d)-[:BASED_ON]->(f:Fact) WHERE f.author IS NOT NULL AND f.at <= $at |
{id: f.id, text: f.text, agent: f.agent,
retractions: COLLECT { MATCH (r:Retraction {target: f.id}) WHERE f.retracted IS NOT NULL AND r.at <= $at RETURN r.at },
firsthand: COUNT { MATCH (f)-[:SOURCED_FROM]->(s:Source) WHERE s.kind IN $firsthand } +
COUNT { MATCH (f)-[:SOURCE]->(:SourceItem) },
items: [(f)-[:SOURCE]->(c:SourceItem) |
{id: c.id, system: c.system, externalId: c.externalId, title: c.title, url: c.url,
retractions: COLLECT { MATCH (r:Retraction {target: c.id})
WHERE c.retracted IS NOT NULL AND r.at <= $at RETURN r.at },
changes: COLLECT { MATCH (v:SourceVersion {item: c.id})
WHERE v.at <= $at AND v.updatedAtMs > d.at RETURN {ms: v.updatedAtMs, at: v.at} }}],
contradictedBy: [(f)-[:CONTRADICTS]-(o:Fact) WHERE (o.author IS NOT NULL AND o.retracted IS NULL) AND o.at > d.at AND o.at <= $at |
{id: o.id, text: o.text, at: o.at}]}] AS facts
ORDER BY d.at DESC, d.id
