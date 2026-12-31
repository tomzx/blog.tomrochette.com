DELETE FROM reactions
WHERE rowid NOT IN (
  SELECT MAX(rowid)
  FROM reactions
  GROUP BY post_slug, fingerprint
);

CREATE UNIQUE INDEX idx_reactions_post_fingerprint
  ON reactions (post_slug, fingerprint);
