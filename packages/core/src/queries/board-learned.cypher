// The board: how many visible facts were LEARNED_WHILE doing each task. Parameters: none.
MATCH (f:Fact)-[:LEARNED_WHILE]->(t:Task) WHERE f.author IS NOT NULL AND f.retracted IS NULL
RETURN t.id AS task, count(f) AS n
