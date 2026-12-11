// Ask: the 8 visible imported items (SEARCH_TOP_K) nearest the question's embedding $q, by cosine
// similarity in the source_item_embedding vector index. Parameters: $q.
CALL db.index.vector.queryNodes('source_item_embedding', 8, $q) YIELD node, score
WHERE node.author IS NOT NULL AND node.retracted IS NULL
RETURN node.id AS id, score
