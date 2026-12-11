// The current version of each shared MCP server (LLD-13). Parameters: none.
MATCH (s:McpServer) WHERE s.current = true
RETURN s.id AS id, s.name AS name, s.description AS description,
s.transport AS transport, s.env AS env, s.author AS author, s.at AS at, s.hlc AS hlc,
s.replaces AS replaces
