// The best decision whose choice holds the words $decision (lowercase) as of $at: current first,
// then the newest. Parameters: $decision, $at.
MATCH (d:Decision) WHERE (d.author IS NOT NULL AND d.retracted IS NULL) AND d.at <= $at AND
toLower(d.choice) CONTAINS $decision
RETURN d.id AS id, d.at AS at, NOT EXISTS { MATCH (d)<-[:SUPERSEDES]-(n:Decision)
WHERE (n.author IS NOT NULL AND n.retracted IS NULL) AND n.at <= $at } AS current
ORDER BY current DESC, at DESC, id LIMIT 1
