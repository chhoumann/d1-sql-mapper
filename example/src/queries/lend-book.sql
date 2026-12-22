INSERT INTO loans (isbn, reader, due)
VALUES (?, ?, date('now', '+14 days'))
RETURNING id, due
