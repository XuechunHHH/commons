// The board: every visible handoff FOR a task, with what is done and what remains. Parameters: none.
MATCH (h:Handoff)-[:FOR]->(t:Task) WHERE h.retracted IS NULL AND h.author IS NOT NULL
RETURN h.id AS id, t.id AS task, h.done AS done, h.remaining AS remaining,
h.author AS author, h.agent AS agent, h.at AS at
