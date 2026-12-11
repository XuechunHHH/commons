// Ask: what an answer shows of the matched imported items $ids that are still visible.
// Parameters: $ids.
MATCH (n:SourceItem) WHERE n.id IN $ids AND (n.author IS NOT NULL AND n.retracted IS NULL)
RETURN n.id AS id, n.system AS system, n.type AS type, n.title AS title,
n.status AS status, n.url AS url
