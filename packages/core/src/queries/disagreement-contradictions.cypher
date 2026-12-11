// Pairs of visible facts where one is recorded as CONTRADICTS the other. Parameters: none.
MATCH (a:Fact)-[:CONTRADICTS]->(b:Fact)
WHERE (a.author IS NOT NULL AND a.retracted IS NULL) AND (b.author IS NOT NULL AND b.retracted IS NULL)
RETURN a.id AS fact, b.id AS contradicts
