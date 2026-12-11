// The visible decision with the ID $decision, and whether it is current (no visible decision
// supersedes it). Parameters: $decision.
MATCH (d:Decision) WHERE (d.author IS NOT NULL AND d.retracted IS NULL) AND
d.id = $decision
RETURN d.id AS id, d.choice AS choice, d.at AS at,
size([(d)<-[:SUPERSEDES]-(n:Decision) WHERE (n.author IS NOT NULL AND n.retracted IS NULL) | n.id]) = 0 AS current
