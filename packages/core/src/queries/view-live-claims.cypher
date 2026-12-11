// The live claims at $now (epoch milliseconds) on visible tasks, with the agent that made each.
// Parameters: $now.
MATCH (t:Task)-[c:CLAIMED_BY]->(m:Member)
WHERE (t.author IS NOT NULL AND t.retracted IS NULL) AND (c.until > $now AND c.retracted IS NULL AND c.released IS NULL)
RETURN t.id AS task, c.id AS claim, m.key AS member, c.until AS until, c.agent AS agent
