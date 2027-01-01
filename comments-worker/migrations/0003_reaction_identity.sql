CREATE TABLE reactions_new (
  post_slug TEXT NOT NULL,
  emoji TEXT NOT NULL,
  identity TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (post_slug, emoji, identity)
);

INSERT INTO reactions_new (post_slug, emoji, identity, created_at)
SELECT post_slug, emoji, 'anon:' || fingerprint, created_at
FROM reactions;

DROP TABLE reactions;
ALTER TABLE reactions_new RENAME TO reactions;

CREATE INDEX idx_reactions_post_slug ON reactions (post_slug);
CREATE UNIQUE INDEX idx_reactions_post_identity ON reactions (post_slug, identity);
