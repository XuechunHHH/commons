// The IDs of current decisions: visible, and not superseded by a visible decision. Parameters: none.
MATCH (d:Decision) WHERE (d.author IS NOT NULL AND d.retracted IS NULL)
AND NOT EXISTS { MATCH (d)<-[:SUPERSEDES]-(newest:Decision) WHERE (newest.author IS NOT NULL AND newest.retracted IS NULL) }
RETURN d.id AS id
