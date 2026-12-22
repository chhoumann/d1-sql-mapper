import { all } from "d1-sql-mapper";
import authorStats from "./queries/author-stats.sql";
import lendBook from "./queries/lend-book.sql";
import searchBooks from "./queries/search-books.sql";

interface Env {
  DB: D1Database;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/loans") {
      const { isbn, reader } = await request.json<{ isbn: string; reader: string }>();
      const [loan] = await all(env.DB, lendBook, isbn, reader);
      return Response.json(loan, { status: 201 });
    }
    if (url.pathname === "/authors") return Response.json(await all(env.DB, authorStats));
    if (url.pathname === "/books") return Response.json(await all(env.DB, searchBooks, url.searchParams.get("title"), 20));
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
