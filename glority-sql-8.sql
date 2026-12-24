-- glority-sql-8.sql
-- صور الأغلفة المرفوعة من الجهاز (تُشغَّل مرة واحدة في D1 → Console)
CREATE TABLE IF NOT EXISTS cover_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,
  mime TEXT NOT NULL,
  bytes BLOB NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cover_images_created ON cover_images (created_at);
