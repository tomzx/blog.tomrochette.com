CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  post_slug TEXT NOT NULL,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_avatar TEXT,
  author_url TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_comments_post_slug ON comments (post_slug, created_at);

CREATE TABLE reactions (
  post_slug TEXT NOT NULL,
  emoji TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (post_slug, emoji, fingerprint)
);

CREATE INDEX idx_reactions_post_slug ON reactions (post_slug);
