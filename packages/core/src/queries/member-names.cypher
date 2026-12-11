// Every member's key and display name, to show authors by name. Parameters: none.
MATCH (m:Member) RETURN m.key AS key, m.name AS name
