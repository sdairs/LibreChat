-- 1. Search table shape: ReplacingMergeTree + text index + JSON
CREATE TABLE messages_search
(
    message_id UUID,
    conversation_id UUID,
    user_id String,
    tenant_id LowCardinality(String) DEFAULT '',
    sender LowCardinality(String),
    text String,
    meta JSON,
    updated_at DateTime64(3),
    is_deleted UInt8 DEFAULT 0,
    INDEX idx_text text TYPE text(tokenizer = splitByNonAlpha) GRANULARITY 1
)
ENGINE = ReplacingMergeTree(updated_at, is_deleted)
ORDER BY (user_id, conversation_id, message_id)
SETTINGS enable_block_number_column = 1, enable_block_offset_column = 1;

INSERT INTO messages_search (message_id, conversation_id, user_id, sender, text, meta, updated_at) VALUES
(generateUUIDv4(), generateUUIDv4(), 'u1', 'User', 'how do I configure postgres replication', '{"model":"gpt-5"}', now64()),
(generateUUIDv4(), generateUUIDv4(), 'u1', 'Assistant', 'to configure replication in postgres you edit wal_level', '{"model":"gpt-5"}', now64()),
(generateUUIDv4(), generateUUIDv4(), 'u2', 'User', 'clickhouse text search example', '{}', now64());

-- 2. Token search with user scoping + recency
SELECT count() FROM messages_search FINAL
WHERE user_id = 'u1' AND hasAnyTokens(text, ['postgres', 'replication']);

SELECT count() FROM messages_search FINAL
WHERE user_id = 'u1' AND hasAllTokens(text, ['configure', 'replication']);

-- 3. Lightweight UPDATE (beta, patch parts)
UPDATE messages_search SET text = 'edited message about postgres' WHERE user_id = 'u2';
SELECT text FROM messages_search FINAL WHERE user_id = 'u2';

-- 4. Lightweight DELETE
DELETE FROM messages_search WHERE user_id = 'u2';
SELECT count() FROM messages_search FINAL WHERE user_id = 'u2';

-- 5. JSON path access
SELECT meta.model FROM messages_search FINAL WHERE user_id = 'u1' LIMIT 1;
