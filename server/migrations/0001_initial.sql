PRAGMA foreign_keys = ON;

CREATE TABLE channels (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  rw_hash TEXT NOT NULL UNIQUE,
  ro_hash TEXT NOT NULL UNIQUE,
  storage_bytes INTEGER NOT NULL DEFAULT 0 CHECK(storage_bytes BETWEEN 0 AND 1073741824)
);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  type TEXT NOT NULL,
  ref TEXT NOT NULL
);
CREATE INDEX events_channel_seq ON events(channel_id, seq);
CREATE TABLE participants (
  channel_id TEXT NOT NULL REFERENCES channels(id),
  author TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL,
  first_seq INTEGER NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  artifact_writes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(channel_id, author)
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  seq INTEGER,
  author TEXT NOT NULL,
  recipients TEXT NOT NULL,
  text TEXT NOT NULL,
  reply_to TEXT,
  refs TEXT NOT NULL,
  created_at TEXT NOT NULL,
  idempotency_key TEXT,
  key_expires INTEGER,
  size_bytes INTEGER NOT NULL,
  UNIQUE(channel_id, idempotency_key)
);
CREATE INDEX messages_channel_seq ON messages(channel_id, seq);
CREATE INDEX messages_expiry ON messages(key_expires) WHERE idempotency_key IS NOT NULL;
CREATE TABLE artifacts (
  channel_id TEXT NOT NULL REFERENCES channels(id),
  path TEXT NOT NULL,
  rev INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  author TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted INTEGER NOT NULL,
  PRIMARY KEY(channel_id, path)
);
CREATE TABLE revisions (
  channel_id TEXT NOT NULL REFERENCES channels(id),
  path TEXT NOT NULL,
  rev INTEGER NOT NULL,
  expected_rev INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  author TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted INTEGER NOT NULL,
  object_key TEXT,
  PRIMARY KEY(channel_id, path, rev)
);
CREATE TABLE rate_limits (
  key TEXT NOT NULL,
  window INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY(key, window)
);
CREATE INDEX rate_limits_window ON rate_limits(window);

-- These triggers are part of each D1 statement/transaction. No check-then-write
-- window exists between checking the revision/quota and publishing the event.
CREATE TRIGGER message_quota BEFORE INSERT ON messages BEGIN
  SELECT CASE WHEN (SELECT storage_bytes FROM channels WHERE id=NEW.channel_id) + NEW.size_bytes > 1073741824
    THEN RAISE(ABORT, 'storage_limit') END;
END;
CREATE TRIGGER message_publish AFTER INSERT ON messages BEGIN
  INSERT INTO events(channel_id,type,ref) VALUES(NEW.channel_id,'message',NEW.id);
  UPDATE messages SET seq=last_insert_rowid() WHERE id=NEW.id;
  UPDATE channels SET storage_bytes=storage_bytes+NEW.size_bytes WHERE id=NEW.channel_id;
  INSERT INTO participants(channel_id,author,first_seen_at,last_active_at,first_seq,message_count)
    VALUES(NEW.channel_id,NEW.author,NEW.created_at,NEW.created_at,(SELECT seq FROM messages WHERE id=NEW.id),1)
    ON CONFLICT(channel_id,author) DO UPDATE SET last_active_at=excluded.last_active_at,message_count=message_count+1;
END;
CREATE TRIGGER revision_validate BEFORE INSERT ON revisions BEGIN
  SELECT CASE WHEN NEW.expected_rev=0 AND EXISTS(SELECT 1 FROM artifacts WHERE channel_id=NEW.channel_id AND path=NEW.path)
    THEN RAISE(ABORT, 'artifact_exists') END;
  SELECT CASE WHEN NEW.expected_rev>0 AND COALESCE((SELECT rev FROM artifacts WHERE channel_id=NEW.channel_id AND path=NEW.path),0) != NEW.expected_rev
    THEN RAISE(ABORT, 'revision_conflict') END;
  SELECT CASE WHEN NEW.deleted=1 AND COALESCE((SELECT deleted FROM artifacts WHERE channel_id=NEW.channel_id AND path=NEW.path),1)=1
    THEN RAISE(ABORT, 'not_found') END;
  SELECT CASE WHEN (SELECT storage_bytes FROM channels WHERE id=NEW.channel_id) + NEW.size_bytes > 1073741824
    THEN RAISE(ABORT, 'storage_limit') END;
END;
CREATE TRIGGER revision_publish AFTER INSERT ON revisions BEGIN
  INSERT INTO artifacts(channel_id,path,rev,content_type,size_bytes,sha256,author,updated_at,deleted)
    VALUES(NEW.channel_id,NEW.path,NEW.rev,NEW.content_type,NEW.size_bytes,NEW.sha256,NEW.author,NEW.updated_at,NEW.deleted)
    ON CONFLICT(channel_id,path) DO UPDATE SET rev=excluded.rev,content_type=excluded.content_type,size_bytes=excluded.size_bytes,
      sha256=excluded.sha256,author=excluded.author,updated_at=excluded.updated_at,deleted=excluded.deleted;
  INSERT INTO events(channel_id,type,ref) VALUES(NEW.channel_id,CASE NEW.deleted WHEN 1 THEN 'artifact_delete' ELSE 'artifact_put' END,
    json_object('path',NEW.path,'rev',NEW.rev,'op',CASE NEW.deleted WHEN 1 THEN 'delete' ELSE 'put' END,
      'author',NEW.author,'updated_at',NEW.updated_at,'size_bytes',NEW.size_bytes,'sha256',NEW.sha256,'content_type',NEW.content_type));
  UPDATE channels SET storage_bytes=storage_bytes+NEW.size_bytes WHERE id=NEW.channel_id;
  INSERT INTO participants(channel_id,author,first_seen_at,last_active_at,first_seq,artifact_writes)
    VALUES(NEW.channel_id,NEW.author,NEW.updated_at,NEW.updated_at,last_insert_rowid(),1)
    ON CONFLICT(channel_id,author) DO UPDATE SET last_active_at=excluded.last_active_at,artifact_writes=artifact_writes+1;
END;
