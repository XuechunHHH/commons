// The visible decisions whose choice holds the words $decision (lowercase), and whether each is
// current. Parameters: $decision.
MATCH (d:Decision) WHERE (d.author IS NOT NULL AND d.retracted IS NULL) AND
toLower(d.choice) CONTAINS $decision
RETURN d.id AS id, d.choice AS choice, d.at AS at,
size([(d)<-[:SUPERSEDES]-(n:Decision) WHERE (n.author IS NOT NULL AND n.retracted IS NULL) | n.id]) = 0 AS current
