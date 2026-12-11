// recall: the visible facts recorded by $at whose text or ABOUT entities hold any of $words
// (lowercase), with their sources. Parameters: $words, $at.
MATCH (f:Fact) WHERE (f.author IS NOT NULL AND f.retracted IS NULL) AND f.at <= $at
WITH f, [(f)-[:ABOUT]->(e:Entity) | e.name] AS about
WHERE any(w IN $words WHERE toLower(f.text) CONTAINS w OR any(a IN about WHERE toLower(a) CONTAINS w))
RETURN f.id AS id, f.text AS text, f.scope AS scope, f.author AS author, f.at AS at, about,
[(f)-[:SOURCED_FROM]->(s:Source) | {kind: s.kind, ref: s.ref}] AS sources
