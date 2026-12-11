// Whether the visible task $task exists, before check scopes to its decisions. Parameters: $task.
MATCH (t:Task {id: $task}) WHERE (t.author IS NOT NULL AND t.retracted IS NULL) RETURN t.id AS id
