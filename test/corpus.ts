export const SCHEMA = `
  CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT NOT NULL, born INTEGER);
  CREATE TABLE books (isbn TEXT PRIMARY KEY, author_id INTEGER NOT NULL, title TEXT NOT NULL, subtitle TEXT, price REAL NOT NULL, cover BLOB, added DATETIME NOT NULL, extra);
  CREATE TABLE backwards (id INTEGER PRIMARY KEY DESC);
  CREATE TABLE keyed (id TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE strict_keyed (id TEXT PRIMARY KEY, anything ANY) STRICT;
  CREATE TABLE computed (a INTEGER NOT NULL, twice INTEGER AS (a * 2), shout TEXT NOT NULL AS (upper(a)) STORED);
  CREATE VIEW titles AS SELECT title AS t, subtitle, COUNT(*) OVER () AS n FROM books;
  CREATE VIEW counted (total) AS SELECT COUNT(*) FROM books;
  CREATE VIRTUAL TABLE pages USING fts5(body);
`;

/** Queries with the type they must infer, written as a function. */
export const QUERIES: readonly [sql: string, type: string][] = [
  // Columns
  ["SELECT id, name, born FROM authors", "() => { id: number, name: string, born: number | null }"],
  ["SELECT isbn FROM books", "() => { isbn: string | null }"],
  ["SELECT id FROM backwards", "() => { id: number | null }"],
  ["SELECT id FROM keyed", "() => { id: string }"],
  ["SELECT * FROM strict_keyed", "() => { id: string, anything: unknown }"],
  ["SELECT * FROM computed", "() => { a: number, twice: number | null, shout: string }"],
  ["SELECT cover, added, extra FROM books", "() => { cover: number[] | null, added: string | number, extra: unknown }"],
  ["SELECT rowid, oid AS o FROM books", "() => { rowid: number, o: number }"],
  ["SELECT a.*, b.title FROM authors a, books b", "() => { id: number, name: string, born: number | null, title: string }"],
  ["SELECT main.authors.name FROM authors", "() => { name: string }"],
  ["SELECT * FROM titles", "() => { t: string, subtitle: string | null, n: number }"],
  ["SELECT total FROM counted", "() => { total: number }"],
  ["SELECT body, rank FROM pages WHERE pages MATCH ?", "(pages: string) => { body: unknown, rank: unknown }"],
  // Expressions
  ["SELECT COUNT(*) AS n, COUNT(born) AS b FROM authors", "() => { n: number, b: number }"],
  ["SELECT COUNT(*) FROM authors", "() => { COUNT(*): number }"],
  ["SELECT COALESCE(subtitle, title) AS s, COALESCE(subtitle, NULL) AS u FROM books", "() => { s: string, u: string | null }"],
  ["SELECT COALESCE(subtitle, 0) AS s, IFNULL(price, subtitle) AS p FROM books", "() => { s: string | number, p: number }"],
  ["SELECT NULL AS nil, 1 AS one, 'x' AS x, x'00' AS blob, TRUE AS yes", "() => { nil: null, one: number, x: string, blob: number[], yes: number }"],
  ["SELECT title || '!' AS t, title || subtitle AS s FROM books", "() => { t: string, s: string | null }"],
  ["SELECT price * 2 AS d, price / 2 AS h, price / price AS r, price % 0.5 AS m FROM books", "() => { d: number, h: number, r: number | null, m: number | null }"],
  ["SELECT born = 1 AS eq, born IS 1 AS same, born IS NULL AS missing FROM authors", "() => { eq: number | null, same: number, missing: number }"],
  ["SELECT CASE WHEN born IS NULL THEN 0 ELSE born END AS b, CASE born WHEN 1 THEN 'a' END AS c FROM authors", "() => { b: number, c: string | null }"],
  ["SELECT IIF(born > 0, born, 0) AS b FROM authors", "() => { b: number }"],
  ["SELECT CAST(extra AS TEXT) AS t, CAST(title AS NUMERIC) AS n FROM books", "() => { t: string | null, n: number }"],
  ["SELECT upper(title) AS u, length(subtitle) AS l, substr(cover, 1) AS s FROM books", "() => { u: string, l: number | null, s: number[] | null }"],
  ["SELECT datetime('now') AS now, datetime('nonsense') AS bad, date(added) AS d FROM books", "() => { now: string, bad: string | null, d: string | null }"],
  ["SELECT json_extract(extra, '$.a') AS a, extra ->> 'b' AS b, extra -> 'c' AS c FROM books", "() => { a: string | number | null, b: string | number | null, c: string | null }"],
  ["SELECT 1e999 AS infinite", "() => { infinite: number | null }"],
  ["SELECT EXISTS (SELECT 1 FROM books) AS any_books, 1 IN () AS never", "() => { any_books: number, never: number }"],
  // Aggregates over no rows
  ["SELECT SUM(price) AS s, TOTAL(price) AS t, MAX(title) AS m FROM books", "() => { s: number | null, t: number, m: string | null }"],
  ["SELECT author_id, SUM(price) AS s, MAX(title) AS m FROM books GROUP BY author_id", "() => { author_id: number, s: number, m: string }"],
  ["SELECT author_id, SUM(price) FILTER (WHERE price > 1) AS s FROM books GROUP BY 1", "() => { author_id: number, s: number | null }"],
  ["SELECT title, COUNT(*) AS n FROM books", "() => { title: string | null, n: number }"],
  ["SELECT title, COUNT(*) AS n FROM books WHERE title IS NOT NULL", "() => { title: string | null, n: number }"],
  ["SELECT name, (SELECT COUNT(authors.id)) AS n FROM authors", "() => { name: string | null, n: number }"],
  ["SELECT SUM(price) OVER () AS s, LAG(title) OVER (ORDER BY title) AS p, ROW_NUMBER() OVER () AS r FROM books", "() => { s: number, p: string | null, r: number }"],
  ["SELECT SUM(price) OVER (ROWS BETWEEN 2 PRECEDING AND 1 PRECEDING) AS s FROM books", "() => { s: number | null }"],
  // Joins
  ["SELECT a.name, b.title FROM authors a LEFT JOIN books b ON b.author_id = a.id", "() => { name: string, title: string | null }"],
  ["SELECT a.name, b.title FROM authors a RIGHT JOIN books b ON b.author_id = a.id", "() => { name: string | null, title: string }"],
  ["SELECT a.name, b.title FROM authors a FULL JOIN books b ON b.author_id = a.id", "() => { name: string | null, title: string | null }"],
  ["SELECT a.name, b.title FROM authors a LEFT JOIN books b ON b.author_id = a.id WHERE b.price > 1", "() => { name: string, title: string }"],
  ["SELECT a.name, b.title FROM authors a LEFT JOIN (books b JOIN keyed k ON k.id = b.isbn) ON b.author_id = a.id", "() => { name: string, title: string | null }"],
  ["SELECT * FROM (SELECT id, name FROM authors) JOIN (SELECT id, born FROM authors) USING (id)", "() => { id: number, name: string, born: number | null }"],
  ["SELECT * FROM (SELECT id, name FROM authors) FULL JOIN (SELECT id, born FROM authors) USING (id)", "() => { id: number | null, name: string | null, born: number | null }"],
  // What WHERE proves
  ["SELECT isbn FROM books WHERE isbn IS NOT NULL", "() => { isbn: string }"],
  ["SELECT isbn FROM books WHERE isbn = ?", "(isbn: string) => { isbn: string }"],
  ["SELECT isbn, subtitle FROM books WHERE isbn > 'a' AND subtitle LIKE 'x%'", "() => { isbn: string, subtitle: string }"],
  ["SELECT isbn FROM books WHERE isbn IS NOT NULL OR price > 1", "() => { isbn: string | null }"],
  ["SELECT isbn FROM books WHERE NOT (isbn IS NULL)", "() => { isbn: string }"],
  ["SELECT isbn FROM books WHERE NOT (isbn IS NOT NULL)", "() => { isbn: string | null }"],
  ["SELECT isbn FROM books WHERE isbn NOT IN (SELECT id FROM keyed)", "() => { isbn: string | null }"],
  ["SELECT isbn FROM books WHERE isbn IS subtitle", "() => { isbn: string | null }"],
  // Subqueries, compounds and common table expressions
  ["SELECT (SELECT title FROM books) AS t, (SELECT COUNT(*) FROM books) AS n", "() => { t: string | null, n: number }"],
  ["SELECT title AS v FROM books UNION ALL SELECT born FROM authors", "() => { v: string | number | null }"],
  ["VALUES (1, 'a'), (NULL, 'b')", "() => { column1: number | null, column2: string }"],
  ["WITH RECURSIVE c (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?) SELECT n FROM c", "(n: number) => { n: number }"],
  ["WITH RECURSIVE c AS (SELECT 1 AS n UNION ALL SELECT NULL FROM c LIMIT 3) SELECT n FROM c", "() => { n: number | null }"],
  ["SELECT value, key FROM json_each(?)", "(p1: string | null) => { value: string | number | null, key: string | number | null }"],
  // Writes
  ["INSERT INTO authors (name) VALUES (?)", "(name: string) => never"],
  ["INSERT INTO authors VALUES (?, ?, ?) RETURNING id, name AS n", "(id: number | null, name: string, born: number | null) => { id: number, n: string }"],
  ["INSERT INTO authors (id, name) SELECT author_id, ? FROM books WHERE true ON CONFLICT (id) DO UPDATE SET name = excluded.name, born = ?", "(name: string, born: number | null) => never"],
  ["UPDATE books SET subtitle = ?, price = price + ? WHERE isbn = ? RETURNING isbn, subtitle", "(subtitle: string | null, p2: number, isbn: string) => { isbn: string, subtitle: string | null }"],
  ["UPDATE books SET isbn = ? WHERE isbn = ? RETURNING isbn", "(isbn: string | null, isbn_2: string) => { isbn: string | null }"],
  ["UPDATE books SET title = COALESCE(?, title) WHERE isbn = ?", "(title: string | null, isbn: string) => never"],
  ["UPDATE books SET (title, price) = (?, ?)", "(title: string, price: number) => never"],
  ["DELETE FROM books WHERE isbn = ? RETURNING *", "(isbn: string) => { isbn: string, author_id: number, title: string, subtitle: string | null, price: number, cover: number[] | null, added: string | number, extra: unknown }"],
  // Parameters
  ["SELECT 1 AS x FROM books WHERE title = ?1 OR subtitle = ?1", "(title: string) => { x: number }"],
  ["SELECT 1 AS x FROM books WHERE ?1 IS NULL OR title = ?1", "(title: string | null) => { x: number }"],
  ["SELECT 1 AS x FROM books WHERE title = :name AND subtitle = :name AND price > @min", "(name: string, min: number) => { x: number }"],
  ["SELECT 1 AS x FROM books WHERE author_id = ?2 AND title = ?1", "(title: string, author_id: number) => { x: number }"],
  ["SELECT 1 AS x FROM books WHERE author_id = ?1 OR title = ?1", "(author_id: string | number) => { x: number }"],
  ["SELECT 1 AS x FROM books WHERE price BETWEEN ? AND ? AND isbn IN (?, ?) LIMIT ? OFFSET ?", "(price: number, price_2: number, isbn: string, isbn_4: string, limit: number, offset: number) => { x: number }"],
  ["SELECT 1 AS x FROM books WHERE (price, isbn) < (?, ?)", "(price: number, isbn: string) => { x: number }"],
  ["SELECT 1 AS x FROM books WHERE title IS ?", "(title: string | null) => { x: number }"],
  ["SELECT 1 AS x FROM books WHERE title LIKE '%' || ? || '%'", "(p1: string) => { x: number }"],
  ["SELECT 1 AS x FROM books WHERE lower(title) = ? AND cover = ?", "(p1: string, cover: ArrayBuffer | Uint8Array) => { x: number }"],
  ["SELECT ? AS echoed, CAST(? AS INTEGER) AS n", "(p1: SqlValue, p2: SqlValue) => { echoed: unknown, n: number | null }"],
  ["SELECT ?2 AS x", "(p1: SqlValue, p2: SqlValue) => { x: unknown }"],
  ["SELECT 1 AS x FROM books WHERE extra = ?", "(extra: NonNullable<SqlValue>) => { x: number }"],
];
