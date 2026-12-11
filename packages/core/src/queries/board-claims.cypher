// The board: every claim on a task that was not retracted, live or not. Parameters: none.
MATCH (t:Task)-[c:CLAIMED_BY]->(m:Member) WHERE c.retracted IS NULL
RETURN c.id AS id, t.id AS task, m.key AS member, c.agent AS agent, c.at AS at,
c.until AS until, c.released AS released
