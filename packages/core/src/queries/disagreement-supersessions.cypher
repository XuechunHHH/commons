// Decisions superseded by more than one current decision: two people replaced the same decision.
// Parameters: none.
MATCH (old:Decision)<-[:SUPERSEDES]-(newer:Decision)
WHERE (old.author IS NOT NULL AND old.retracted IS NULL) AND (newer.author IS NOT NULL AND newer.retracted IS NULL)
AND NOT EXISTS { MATCH (newer)<-[:SUPERSEDES]-(newest:Decision) WHERE (newest.author IS NOT NULL AND newest.retracted IS NULL) }
WITH old, collect(newer.id) AS by WHERE size(by) > 1
RETURN old.id AS decision, by
