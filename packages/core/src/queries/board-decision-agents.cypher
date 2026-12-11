// The board: which agent, if any, recorded each visible decision. Parameters: none.
MATCH (d:Decision) WHERE d.author IS NOT NULL AND d.retracted IS NULL
RETURN d.id AS id, d.agent AS agent
