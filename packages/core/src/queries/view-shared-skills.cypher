// The current version of each shared skill (LLD-13). Parameters: none.
MATCH (s:Skill) WHERE s.current = true
RETURN s.id AS id, s.name AS name, s.description AS description, s.body AS body,
s.author AS author, s.at AS at, s.hlc AS hlc, s.replaces AS replaces
