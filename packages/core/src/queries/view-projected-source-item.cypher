// What the project holds of the imported item $id, for a connector to decide whether to write it:
// retracted, or its last update and content hash. Parameters: $id.
MATCH (n:SourceItem {id: $id}) WHERE n.retracted = true OR n.versionEvent IS NOT NULL
RETURN n.retracted AS retracted, n.updatedAt AS updatedAt, n.contentHash AS contentHash,
n.fields AS fields
