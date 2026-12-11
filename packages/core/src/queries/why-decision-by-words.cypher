// The visible decisions whose choice holds every one of $words (lowercase), in any order, and
// whether each is current. Parameters: $words.
MATCH (d:Decision) WHERE (d.author IS NOT NULL AND d.retracted IS NULL) AND
all(w IN $words WHERE toLower(d.choice) CONTAINS w)
RETURN d.id AS id, d.choice AS choice, d.at AS at,
size([(d)<-[:SUPERSEDES]-(n:Decision) WHERE (n.author IS NOT NULL AND n.retracted IS NULL) | n.id]) = 0 AS current
