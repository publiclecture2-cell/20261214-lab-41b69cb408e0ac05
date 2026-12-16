CREATE TABLE IF NOT EXISTS article_edits (
    slug TEXT PRIMARY KEY,
    fields TEXT NOT NULL,
    revision INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS card_projects (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    document TEXT NOT NULL
);
