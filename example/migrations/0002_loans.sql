CREATE TABLE loans (
  id INTEGER PRIMARY KEY,
  isbn TEXT NOT NULL REFERENCES books (isbn),
  reader TEXT NOT NULL,
  due TEXT NOT NULL,
  returned TEXT
);

CREATE INDEX loans_by_reader ON loans (reader);
