// Every proposed update to an imported item that counts (not refused), with the facts and decisions
// it is BECAUSE of. Parameters: none.
MATCH (p:UpdateProposal) WHERE p.author IS NOT NULL AND p.refused IS NULL
RETURN p.id AS id, p.target AS target, p.system AS system, p.externalId AS externalId,
p.baseUpdatedAt AS baseUpdatedAt, p.baseState AS baseState, p.change AS change,
p.reason AS reason,
p.author AS author, p.agent AS agent, p.at AS at, p.hlc AS hlc, p.state AS state,
p.decision AS decision, p.decidedBy AS decidedBy, p.decidedAt AS decidedAt,
p.detail AS detail, p.sentBy AS sentBy, p.sentAt AS sentAt,
[(p)-[:BECAUSE]->(n) WHERE (n.author IS NOT NULL AND n.retracted IS NULL) | n.id] AS because
