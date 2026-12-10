-- Backscroll schema fixture: v22.sql
-- Hermetic schema-only fixture extending V21 with durable MCP sync tasks.

BEGIN TRANSACTION;
CREATE TABLE annotations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_uuid TEXT,
    source_path TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'agent',
    created_at TEXT NOT NULL,
    UNIQUE(source_path, ordinal, kind)
);

CREATE INDEX idx_annotations_kind ON annotations(kind);
CREATE INDEX idx_annotations_uuid ON annotations(item_uuid);

CREATE TABLE chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id TEXT NOT NULL,
    chunk_idx INTEGER NOT NULL,
    content TEXT NOT NULL,
    token_count INTEGER NOT NULL,
    created_at INTEGER NOT NULL, embedding BLOB,
    UNIQUE(source_id, chunk_idx)
);
CREATE INDEX idx_chunks_source_id ON chunks (source_id);

CREATE TABLE correction_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_uuid TEXT,
    source_path TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    detector TEXT NOT NULL,
    confidence REAL NOT NULL,
    extraction_version INTEGER NOT NULL,
    UNIQUE(source_path, ordinal, detector)
);
CREATE INDEX idx_correction_signals_confidence ON correction_signals(confidence DESC);
CREATE INDEX idx_correction_signals_detector ON correction_signals(detector);
CREATE INDEX idx_correction_signals_source ON correction_signals(source_path);

CREATE TABLE dynamic_stopwords (term TEXT PRIMARY KEY);

CREATE TABLE embedding_metadata (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chunk_id INTEGER NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
    model_name TEXT NOT NULL,
    model_version TEXT NOT NULL,
    dimensions INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE indexed_files (
    path TEXT PRIMARY KEY,
    hash TEXT NOT NULL,
    last_indexed DATETIME DEFAULT CURRENT_TIMESTAMP
, file_size INTEGER, file_mtime TEXT);

CREATE TABLE message_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signature TEXT UNIQUE NOT NULL,
    normalization_version INTEGER NOT NULL,
    template_text TEXT NOT NULL,
    occurrence_count INTEGER NOT NULL DEFAULT 1,
    first_seen TEXT,
    last_seen TEXT
);
CREATE INDEX idx_templates_sig ON message_templates(signature);
CREATE INDEX idx_templates_version ON message_templates(normalization_version);

CREATE TABLE schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_on TEXT NOT NULL,
            checksum TEXT NOT NULL
        );

CREATE TABLE search_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL DEFAULT 'session',
    source_path TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    timestamp TEXT,
    uuid TEXT UNIQUE,
    project TEXT,
    content_type TEXT NOT NULL DEFAULT 'text',
    extraction_version INTEGER,
    was_interrupted INTEGER
);
CREATE INDEX idx_search_items_project ON search_items(project);
CREATE INDEX idx_search_items_source_path ON search_items(source_path);

CREATE VIRTUAL TABLE messages_fts USING fts5(
    text,
    content=search_items,
    content_rowid=id,
    tokenize='porter unicode61'
);
CREATE VIRTUAL TABLE messages_vocab USING fts5vocab(messages_fts, 'row');

CREATE TRIGGER search_items_ad_msg AFTER DELETE ON search_items
WHEN old.content_type IN ('text', 'code', 'reasoning') BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES('delete', old.id, old.text);
END;
CREATE TRIGGER search_items_ad_tool AFTER DELETE ON search_items
WHEN old.content_type = 'tool' BEGIN
    INSERT INTO tool_fts(tool_fts, rowid, text) VALUES('delete', old.id, old.text);
END;
CREATE TRIGGER search_items_ai_msg AFTER INSERT ON search_items
WHEN new.content_type IN ('text', 'code', 'reasoning') BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER search_items_ai_tool AFTER INSERT ON search_items
WHEN new.content_type = 'tool' BEGIN
    INSERT INTO tool_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER search_items_au_msg AFTER UPDATE ON search_items
WHEN old.content_type IN ('text', 'code', 'reasoning') BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES('delete', old.id, old.text);
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER search_items_au_tool AFTER UPDATE ON search_items
WHEN old.content_type = 'tool' BEGIN
    INSERT INTO tool_fts(tool_fts, rowid, text) VALUES('delete', old.id, old.text);
    INSERT INTO tool_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE TABLE session_tags (
    source_path TEXT NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY (source_path, tag)
);
CREATE INDEX idx_session_tags_tag ON session_tags(tag);

CREATE TABLE template_matches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    template_id INTEGER NOT NULL,
    item_uuid TEXT,
    source_path TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    UNIQUE(source_path, ordinal, template_id),
    FOREIGN KEY(template_id) REFERENCES message_templates(id)
);
CREATE INDEX idx_matches_template ON template_matches(template_id);
CREATE INDEX idx_matches_uuid ON template_matches(item_uuid);
CREATE INDEX idx_template_matches_source ON template_matches(source_path);

CREATE TABLE tool_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_uuid TEXT,
    source_path TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    tool_name TEXT NOT NULL,
    command_head TEXT,
    is_error INTEGER,
    exit_code INTEGER,
    extraction_version INTEGER NOT NULL,
    UNIQUE(source_path, ordinal)
);
CREATE INDEX idx_tool_events_tool ON tool_events(tool_name);
CREATE INDEX idx_tool_events_uuid ON tool_events(message_uuid);
CREATE UNIQUE INDEX idx_tool_events_uuid_unique ON tool_events(message_uuid) WHERE message_uuid IS NOT NULL;

CREATE VIRTUAL TABLE tool_fts USING fts5(
    text,
    content=search_items,
    content_rowid=id,
    tokenize='trigram'
);
CREATE VIRTUAL TABLE tool_vocab USING fts5vocab(tool_fts, 'row');

INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (1, 'V1 core schema', '2026-08-22 18:41:06', '4e07949ccd3912fb3c0e149be9a2e05fdd51f8cedb8df1f28b3bb5ac5afe532a');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (2, 'V2 embedding tables', '2026-08-22 18:41:06', '37dc9627f01f0e2d0fbea6bba5cd9f609d5da05089eeb9541a057dd2290cf8af');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (3, 'V3 embedding blob column', '2026-08-22 18:41:06', '36cd183f10ff84ab4753be027078cdd710b46efdc830053d4a641af725006ea5');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (4, 'V4 tool_fts trigram index', '2026-08-22 18:41:06', '77e59cf515f33c466282e0f3e921377f584794d0b7cade1704f566374a569a55');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (5, 'V5 drop phantom session_events', '2026-08-22 18:41:06', 'aedaab81efb6bc34d3f664468b71c1a716f5b55d5132156cb43bd7462d549c7b');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (6, 'V6 drop phantom source_metadata column', '2026-08-22 18:41:06', 'a327b9b6e7b8f5fe369c9fc08093ac80a87640daa515890af94b269d430e9378');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (7, 'V7 reasoning content_type routes to messages_fts', '2026-08-22 18:41:06', 'a80704442c2a0084f98e4bc53978364b14d1c6bd3bd99ba6119a2a9ecbd685e7');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (8, 'V8 perennity: extraction_version, was_interrupted, tool_events', '2026-08-22 18:41:06', '6853d72ded3bdc775b52507321c31df44bf35e8277719432ca8aa126ee16cec1');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (9, 'V9 tool_events uuid uniqueness index', '2026-08-22 18:41:06', 'b16094805a4e08f6e0dd56bce5266c7c5fd71934389da9d13c4132076e546ca2');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (10, 'V10 template mining: message_templates, template_matches', '2026-08-22 18:41:06', '0e548d0cb6c47147726f943bfc860500ca9a9bc821df0601998876ea5e9652c2');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (11, 'V11 correction detection: correction_signals', '2026-08-22 18:41:06', '5a7180f901c5feacb67cd104a61e7b7ba9cec69aaeab1d2b5d723459dc590456');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (12, 'V12 agent classification: annotations (free-form labels; enum freeze deferred)', '2026-08-22 18:41:06', 'b3fb66fd2924a9f07a3e4ec0ba253fc1d6965664615a795be6b22d01ab292108');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (13, 'V13 backfill discovery indexes', '2026-08-22 18:41:06', '2172ce531c670806933ffe3005fdc0a2ebb8eb3f84d2bd0d8fa608dddb5d136e');
INSERT INTO schema_migrations (version, name, applied_on, checksum) VALUES (14, 'V14 file metadata prefilter', '2026-08-22 18:41:06', '1f276c51041635b661890341d5de7b3f19b2aa0ed6056ec00179e8406a62da7f');
COMMIT;

ALTER TABLE search_items ADD COLUMN search_echo INTEGER DEFAULT 0;
UPDATE search_items SET search_echo = NULL WHERE source = 'session';
INSERT INTO schema_migrations VALUES (15, 'V15 search echo provenance', '2026-09-10 00:00:00', '9b7b241b37c48b808134c909df64eba2a5bbb3a592a754dad662a8c4826aba09');

ALTER TABLE search_items ADD COLUMN origin TEXT NOT NULL DEFAULT 'unknown'
    CHECK (origin IN ('human', 'assistant', 'system', 'automation', 'unknown'));
ALTER TABLE search_items ADD COLUMN origin_version INTEGER;
INSERT INTO schema_migrations VALUES (16, 'V16 parser-backed message origin', '2026-09-11 00:00:00', 'e80730f36197ce73a4c5d8d900863914cf38b516d742ce66217e9d3c81aed6cf');

ALTER TABLE search_items ADD COLUMN project_evidence TEXT
 CHECK(project_evidence IN ('unknown','path_fallback','registry','native_cwd'));
INSERT INTO schema_migrations VALUES(17,'V17 project attribution evidence','2026-10-13','f29dc8d36c05df4ccba1e63f709b919d032b03a94ab95e282ce8449050cb9c86');

ALTER TABLE indexed_files ADD COLUMN ingestion_fingerprint TEXT;
INSERT INTO schema_migrations VALUES(18,'V18 ingestion semantics fingerprint','2026-10-15','979fffaf1ca510d1213df712d0d43fef57aca88c4da3b77f4115fe27f35e0b72');

ALTER TABLE tool_events ADD COLUMN native_call_id TEXT;
INSERT INTO schema_migrations VALUES(19,'V19 native tool call identity','2026-10-20','b4272408f1d908ec5cce6f18b87af6b9ada909c337455d2da1c651e6e4f2efea');

ALTER TABLE search_items ADD COLUMN session_id TEXT CHECK(session_id IS NULL OR length(session_id)>0);
CREATE TABLE session_identity_tags(source_path TEXT NOT NULL,session_id TEXT NOT NULL CHECK(length(session_id)>0),tag TEXT NOT NULL,PRIMARY KEY(source_path,session_id,tag));
CREATE INDEX idx_session_identity_tags_tag ON session_identity_tags(tag);
CREATE VIEW scoped_session_tags AS SELECT source_path,NULL AS session_id,tag FROM session_tags UNION ALL SELECT source_path,session_id,tag FROM session_identity_tags;
INSERT INTO schema_migrations VALUES(20,'V20 native session identity','2026-10-20','441a23ed3bc6d1ca9366e54ee011ca1a33f0e2e8c1fee1dbdeefba844ffa57aa');

DROP TRIGGER search_items_au_tool;
DROP TRIGGER search_items_au_msg;
CREATE TRIGGER search_items_au_tool AFTER UPDATE ON search_items
WHEN (old.id IS NOT new.id OR old.text IS NOT new.text OR old.content_type IS NOT new.content_type)
BEGIN
    INSERT INTO tool_fts(tool_fts, rowid, text)
    SELECT 'delete', old.id, old.text WHERE old.content_type = 'tool';
    INSERT INTO tool_fts(rowid, text)
    SELECT new.id, new.text WHERE new.content_type = 'tool';
END;
CREATE TRIGGER search_items_au_msg AFTER UPDATE ON search_items
WHEN (old.id IS NOT new.id OR old.text IS NOT new.text OR old.content_type IS NOT new.content_type)
BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text)
    SELECT 'delete', old.id, old.text WHERE old.content_type IN ('text','code','reasoning');
    INSERT INTO messages_fts(rowid, text)
    SELECT new.id, new.text WHERE new.content_type IN ('text','code','reasoning');
END;
CREATE INDEX idx_search_items_echo_pending ON search_items(source_path)
WHERE source = 'session' AND search_echo IS NULL;
CREATE INDEX idx_search_items_echo_zero ON search_items(source_path)
WHERE content_type = 'tool' AND COALESCE(search_echo,0) = 0 AND text LIKE '%backscroll%';

INSERT INTO schema_migrations VALUES(21,'V21 incremental FTS maintenance','2026-10-22','e48f2723c248182d0d4d532976b9b6c195b3a006d7a1fd8b284eb89e257c9ede');

CREATE TABLE mcp_tasks (
    task_id TEXT PRIMARY KEY NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('working', 'completed', 'failed', 'cancelled')),
    phase TEXT NOT NULL CHECK (phase IN ('discovery', 'hashing', 'parsing', 'commit')),
    progress_json TEXT NOT NULL,
    result_json TEXT,
    error_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_mcp_tasks_working ON mcp_tasks(status) WHERE status = 'working';
CREATE INDEX idx_mcp_tasks_expiry ON mcp_tasks(expires_at);
INSERT INTO schema_migrations VALUES(22,'V22 MCP sync tasks','2026-12-10','d2e720dcee876c55825e448e7190a0401b52f0a5f7268acb45ef0cb1ec38e19c');
