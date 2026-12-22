import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";

const MAPPER = join(import.meta.dirname, "../dist/mapper.js");
const directory = mkdtempSync(join(tmpdir(), "d1-sql-protocol-"));
writeFileSync(join(directory, "0001.sql"), "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT);");
afterAll(() => rmSync(directory, { recursive: true }));

type Reply = { id: string; result?: Record<string, unknown> | null; error?: { code: number } };

const frame = (id: string, method: string, params: object): Buffer => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
};

/** Sends raw chunks to a fresh mapper, closes its input, and returns everything it answered. */
async function talk(chunks: readonly Buffer[]): Promise<{ replies: Reply[]; exit: number | null }> {
  const child = spawn(process.execPath, [MAPPER], { stdio: ["pipe", "pipe", "inherit"] });
  const output: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
  for (const chunk of chunks) await new Promise((sent) => child.stdin.write(chunk, () => setImmediate(sent)));
  child.stdin.end();
  const exit = await new Promise<number | null>((done) => child.on("close", done));
  const replies: Reply[] = [];
  for (let rest = Buffer.concat(output); rest.length; ) {
    const start = rest.indexOf("\r\n\r\n") + 4;
    const end = start + Number(/\d+/.exec(rest.toString("latin1", 0, start))![0]);
    replies.push(JSON.parse(rest.toString("utf8", start, end)) as Reply);
    rest = rest.subarray(end);
  }
  return { replies, exit };
}

const open = (encodings: string[]) => [
  frame("init", "initialize", { positionEncodings: encodings }),
  frame("open", "openProject", { projectHandle: "p", configFileName: join(directory, "tsconfig.json"), options: { migrations: "." }, compilerOptions: {} }),
];
const transform = (id: string, content: string, projectHandle = "p") => frame(id, "transform", { projectHandle, fileName: "/src/query.sql", content });

test.each([["utf-16", ["utf-8", "utf-16"], 1], ["utf-8", ["utf-8"], 0]])("offsets use %s when the host offers %j", async (encoding, offered, isUtf16) => {
  const sql = "SELECT '\u00e9\u6f22\u{1F600}' AS face, nope FROM t";
  const good = "SELECT '\u00e9\u6f22\u{1F600}' AS \"\u{1F600}\", name FROM t";
  const { replies } = await talk([...open(offered), transform("bad", sql), transform("good", good)]);
  const at = (text: string, index: number) => (isUtf16 ? index : Buffer.byteLength(text.slice(0, index)));
  expect(replies[0]!.result).toEqual({ positionEncoding: encoding, diagnosticSource: "d1-sql" });
  expect(replies[2]!.result!["diagnostics"]).toEqual([{ messageText: "no such column: nope", start: at(sql, sql.indexOf("nope")), length: 4, code: 1 }]);
  const { text, mappings } = replies[3]!.result as { text: string; mappings: number[][] };
  const name = mappings.at(-1)!;
  expect(name).toEqual([at(text, text.indexOf("name:")), 4, at(good, good.indexOf("name")), 4, 1]);
});

test("a frame may arrive one byte at a time", async () => {
  const bytes = Buffer.concat([...open(["utf-16"]), transform("t", "SELECT '\u{1F600}' AS a")]);
  const whole = await talk([bytes]);
  const split = await talk(Array.from(bytes, (byte) => Buffer.from([byte])));
  expect(split).toEqual(whole);
  expect(whole.replies).toHaveLength(3);
});

test("every request is answered, and the mapper exits when its input closes", async () => {
  const { replies, exit } = await talk([
    ...open(["utf-16"]),
    transform("unknown project", "SELECT 1", "nope"),
    transform("nul", "SELECT 1\0"),
    transform("lone surrogate", "SELECT '\ud800' AS a"),
    frame("unknown method", "shutdown", {}),
    frame("close", "closeProject", { projectHandle: "p" }),
    transform("closed project", "SELECT 1"),
  ]);
  expect(replies.map((r) => r.id)).toEqual(["init", "open", "unknown project", "nul", "lone surrogate", "unknown method", "close", "closed project"]);
  expect(replies.find((r) => r.id === "close")).toEqual({ jsonrpc: "2.0", id: "close", result: null });
  expect(replies.find((r) => r.id === "unknown method")!.error!.code).toBe(-32601);
  for (const id of ["unknown project", "closed project"]) expect(replies.find((r) => r.id === id)!.result!["diagnostics"]).toHaveLength(1);
  expect(exit).toBe(0);
});

test("configuration identity distinguishes migration directories with identical contents", async () => {
  const { mkdirSync, cpSync } = await import("node:fs");
  const other = join(directory, "other");
  mkdirSync(other);
  cpSync(join(directory, "0001.sql"), join(other, "0001.sql"));
  const { replies } = await talk([
    ...open(["utf-16"]),
    frame("other", "openProject", { projectHandle: "other", configFileName: join(directory, "tsconfig.json"), options: { migrations: "other" }, compilerOptions: {} }),
  ]);
  expect(replies[1]!.result!["configIdentity"], "BUG: changing migration paths changes generated imports and must invalidate cached transforms").not.toBe(replies[2]!.result!["configIdentity"]);
  expect(replies[2]!.result!["watchedFiles"]).toEqual([other, join(other, "0001.sql")]);
});
