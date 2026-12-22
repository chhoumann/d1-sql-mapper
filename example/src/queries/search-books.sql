-- ?1 is optional: pass null to list every book.
SELECT b.isbn, b.title, a.name AS author, COALESCE(b.subtitle, '') AS subtitle, l.due
  FROM books b
  JOIN authors a ON a.id = b.author_id
  LEFT JOIN loans l ON l.isbn = b.isbn AND l.returned IS NULL
 WHERE ?1 IS NULL OR b.title LIKE '%' || ?1 || '%'
 ORDER BY b.title
 LIMIT ?2
