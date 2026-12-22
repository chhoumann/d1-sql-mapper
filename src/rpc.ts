export type Handlers = Record<string, (params: never) => unknown>;

/** JSON-RPC over stdio with `Content-Length` framing. Bytes are decoded only once a whole frame has arrived. */
export function serve(handlers: Handlers): void {
  let pending: Buffer = Buffer.alloc(0);
  process.stdin.on("data", (chunk: Buffer) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    for (;;) {
      const headerEnd = pending.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const length = /^Content-Length: *(\d+)/im.exec(pending.toString("latin1", 0, headerEnd));
      if (!length) throw new Error("frame without a Content-Length header");
      const start = headerEnd + 4;
      const end = start + Number(length[1]);
      if (pending.length < end) return;
      const message = JSON.parse(pending.toString("utf8", start, end)) as { id?: string | number; method: string; params: never };
      pending = pending.subarray(end);
      if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, ...reply(handlers, message.method, message.params) });
    }
  });
}

function reply(handlers: Handlers, method: string, params: never): object {
  const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
  if (!handler) return { error: { code: -32601, message: `unknown method ${method}` } };
  try {
    return { result: handler(params) ?? null };
  } catch (error) {
    return { error: { code: -32603, message: String(error) } };
  }
}

function send(message: object): void {
  const body = Buffer.from(JSON.stringify(message));
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
}
