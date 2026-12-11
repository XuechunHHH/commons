// Visible tasks with live claims at $now (epoch milliseconds) from more than one member.
// Parameters: $now.
MATCH (t:Task)-[c:CLAIMED_BY]->(m:Member)
WHERE (t.author IS NOT NULL AND t.retracted IS NULL) AND (c.until > $now AND c.retracted IS NULL AND c.released IS NULL)
WITH t, collect({claim: c.id, member: m.key, until: c.until}) AS claims,
count(DISTINCT m.key) AS members WHERE members > 1
RETURN t.id AS task, claims
