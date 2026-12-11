// The visible imported item (GitHub or Notion) with the entity ID $id. Parameters: $id.
MATCH (i:SourceItem {id: $id}) WHERE (i.author IS NOT NULL AND i.retracted IS NULL)
RETURN i.id AS id, i.system AS system, i.externalId AS externalId, i.title AS title,
i.status AS status, i.url AS url, i.type AS type
