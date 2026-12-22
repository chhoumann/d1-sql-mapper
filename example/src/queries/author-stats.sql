SELECT a.name, COUNT(b.isbn) AS books, AVG(b.price) AS average_price
  FROM authors a
  LEFT JOIN books b ON b.author_id = a.id
 GROUP BY a.id
 ORDER BY books DESC
