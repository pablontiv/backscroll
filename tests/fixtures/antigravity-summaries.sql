CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    workspace_uris TEXT,
    nesting_depth INTEGER,
    parent_conversation_id TEXT
);
INSERT INTO conversation_summaries VALUES
    ('agy-fixture', '["file:///workspace/agy%20fixture","file:///ignored"]', 0, NULL),
    ('agy-depth-child', '[]', 1, NULL),
    ('agy-parent-child', NULL, 0, 'agy-fixture'),
    ('agy-remote', '["file://remote/workspace/project","file:///ignored"]', NULL, NULL);
