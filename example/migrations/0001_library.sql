CREATE TABLE authors (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  born INTEGER
);

CREATE TABLE books (
  isbn TEXT PRIMARY KEY NOT NULL,
  author_id INTEGER NOT NULL REFERENCES authors (id),
  title TEXT NOT NULL,
  subtitle TEXT,
  price REAL NOT NULL
);
