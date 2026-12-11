// Ask: the 8 visible facts (SEARCH_TOP_K) nearest the question's embedding $q, by cosine
// similarity in the fact_embedding vector index. Parameters: $q.
CALL db.index.vector.queryNodes('fact_embedding', 8, $q) YIELD node, score
WHERE node.author IS NOT NULL AND node.retracted IS NULL
RETURN node.id AS id, score
