// The "changed" rule's evidence: the versions of the items in $items imported by $at, with the event
// JSON that holds each version's text. Parameters: $items, $at.
MATCH (v:SourceVersion) WHERE v.item IN $items AND v.at <= $at AND v.retracted IS NULL
MATCH (e:Event {id: v.id})
RETURN v.item AS item, v.id AS id, v.hlc AS hlc, v.at AS at, v.updatedAtMs AS ms, e.json AS json
