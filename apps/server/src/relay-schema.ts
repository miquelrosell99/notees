/** Canonical Envelope v4 relay-log DDL (shared by RelayStorage and the offline/boot v4 upgrade). */
export const RELAY_DDL = `
CREATE TABLE IF NOT EXISTS envelope (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    workspace_id TEXT NOT NULL,
    key_epoch INTEGER NOT NULL DEFAULT 0,
    key_id TEXT,
    payload TEXT NOT NULL,
    protocol_version INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    byte_size INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_envelope_workspace_seq ON envelope (workspace_id, seq);
CREATE INDEX IF NOT EXISTS idx_envelope_workspace_key ON envelope (workspace_id, key_id, seq);

CREATE TABLE IF NOT EXISTS restore_epoch (
    workspace_id TEXT PRIMARY KEY,
    epoch INTEGER NOT NULL DEFAULT 0
);

-- Per-workspace log baseline: envelope.seq is a server-wide AUTOINCREMENT
-- shared by every workspace in relay.db, so MIN(seq) > 1 alone does NOT mean
-- a workspace was pruned (an earlier workspace may hold the lower seqs).
-- first_seq records this workspace's first envelope seq; pruned_count tracks
-- envelopes removed by compaction/prune. Together they tell clients whether
-- a from-scratch replay (ignoreSnapshot) can still rebuild the whole graph.
CREATE TABLE IF NOT EXISTS workspace_log (
    workspace_id TEXT PRIMARY KEY,
    first_seq INTEGER NOT NULL,
    pruned_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS snapshot (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    key_epoch INTEGER NOT NULL DEFAULT 0,
    up_to_seq INTEGER NOT NULL,
    size INTEGER NOT NULL,
    sealed INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshot_workspace ON snapshot (workspace_id, id);

CREATE TABLE IF NOT EXISTS compaction_segment (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    up_to_seq INTEGER NOT NULL,
    cutoff_received_at INTEGER NOT NULL,
    operation_count INTEGER NOT NULL,
    pruned INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_segment_workspace ON compaction_segment (workspace_id, id);

CREATE TABLE IF NOT EXISTS asset (
    asset_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    original_name TEXT NOT NULL,
    uploaded_at TEXT NOT NULL,
    -- E2EE: b64u of the per-asset random 12-byte GCM nonce for
    -- sealed blobs (tag ‖ ct). NULL = plaintext asset — behaves as today.
    iv TEXT,
    key_epoch INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_asset_hash ON asset (hash);

CREATE TABLE IF NOT EXISTS asset_ref (
    hash TEXT PRIMARY KEY,
    refs_count INTEGER NOT NULL DEFAULT 0
);
`;
