// Ask: the visible facts, decisions, and imported items that have no embedding yet and have not
// failed to embed, with the text to embed. Parameters: none.
MATCH (n) WHERE (n:Fact OR n:Decision OR n:SourceItem)
AND n.embedding IS NULL AND n.author IS NOT NULL
AND n.retracted IS NULL AND n.embeddingFailed IS NULL
RETURN n.id AS id, labels(n) AS labels, n.text AS text, n.choice AS choice, n.reason AS reason,
n.title AS title, n.excerpt AS excerpt
