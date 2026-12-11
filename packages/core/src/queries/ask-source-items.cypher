// Ask without embeddings: every visible imported item's title and excerpt, to rank by keywords.
// Parameters: none.
MATCH (n:SourceItem) WHERE (n.author IS NOT NULL AND n.retracted IS NULL)
RETURN n.id AS id, n.title AS title, n.excerpt AS excerpt
