// The newest visible decision that transitively supersedes the decision $anchor, within 50 hops
// (MAX_CHAIN_HOPS): where a why chain starts. Parameters: $anchor.
MATCH p = (head:Decision)-[:SUPERSEDES*1..50]->(a:Decision {id: $anchor})
WHERE (head.author IS NOT NULL AND head.retracted IS NULL)
RETURN head.id AS id, length(p) AS hops, head.at AS at ORDER BY hops DESC, at DESC LIMIT 1
