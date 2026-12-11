// recall: the visible decisions recorded by $at whose choice or reason holds any of $words
// (lowercase), with what each supersedes and what superseded it by $at. Parameters: $words, $at.
MATCH (d:Decision) WHERE (d.author IS NOT NULL AND d.retracted IS NULL) AND d.at <= $at
AND any(w IN $words WHERE toLower(d.choice) CONTAINS w OR toLower(d.reason) CONTAINS w)
RETURN d.id AS id, d.choice AS choice, d.reason AS reason, d.author AS author, d.at AS at,
[(d)-[:SUPERSEDES]->(o:Decision) WHERE (o.author IS NOT NULL AND o.retracted IS NULL) | o.id] AS supersedes,
[(n:Decision)-[:SUPERSEDES]->(d) WHERE (n.author IS NOT NULL AND n.retracted IS NULL) AND n.at <= $at | n.id] AS supersededBy
