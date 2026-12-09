import fs from "node:fs";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import * as tar from "tar";
import type { ArchiveAdapter, ArchiveEntry } from "./types";

/**
 * Archive adapter for tar files. Built on the tar package's pull-based
 * Parser: the archive file is fed to the parser in chunks and the events
 * it produces (entry headers, body chunks, entry ends) are pulled from
 * it one at a time. The adapter only ever reads — it parses listings and
 * streams single entries in memory, and never extracts to disk.
 */
export class TarAdapter implements ArchiveAdapter {
  private filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /**
   * The archive's bytes, decompressed when it is gzipped. The tar
   * package's Parser does not decompress, so gzip input (`.tgz`, `.tar.gz`)
   * is detected by its magic bytes and passed through gunzip first —
   * the behaviour the previous stream-based parser provided implicitly.
   */
  private async *archiveChunks(): AsyncGenerator<Buffer> {
    const fileStream = fs.createReadStream(this.filePath);
    try {
      // Pull the first chunk through the async iterator, which keeps the
      // stream paused: a `data` listener would switch it to flowing
      // mode and discard chunks while the consumer is suspended.
      const iterator = fileStream[Symbol.asyncIterator]();
      const firstStep = await iterator.next();
      if (firstStep.done) return;
      const first = firstStep.value as Buffer;
      if (first[0] === 0x1f && first[1] === 0x8b) {
        const gunzip = zlib.createGunzip();
        fileStream.on("error", (err) => gunzip.destroy(err));
        // Feed gunzip from the same iterator that produced the first
        // chunk. Piping the file stream at this point never flows: the
        // iterator has already claimed the stream's readable side, so a
        // pipe attached afterwards stays paused and decompression
        // stalls forever once the compressed archive spans more than
        // the first chunk. The feed runs alongside the consumer and
        // honours gunzip's backpressure via `drain`.
        const feed = (async () => {
          try {
            let chunk: Buffer | undefined = first;
            while (chunk !== undefined) {
              if (!gunzip.write(chunk)) {
                // Wait for the drain, and remove the losing listener
                // when the wait settles: a `once` listener that never
                // fires stays registered, so one wait per chunk would
                // accumulate an `error` listener per chunk for the
                // whole archive.
                await new Promise<void>((resolve, reject) => {
                  const onDrain = () => {
                    gunzip.removeListener("error", onError);
                    resolve();
                  };
                  const onError = (err: Error) => {
                    gunzip.removeListener("drain", onDrain);
                    reject(err);
                  };
                  gunzip.once("drain", onDrain);
                  gunzip.once("error", onError);
                });
              }
              const step = await iterator.next();
              chunk = step.done ? undefined : (step.value as Buffer);
            }
            gunzip.end();
          } catch (err) {
            gunzip.destroy(err as Error);
          }
        })();
        void feed;
        yield* gunzip as AsyncIterable<Buffer>;
      } else {
        yield first;
        let step = await iterator.next();
        while (!step.done) {
          yield step.value as Buffer;
          step = await iterator.next();
        }
      }
    } finally {
      fileStream.destroy();
    }
  }

  /**
   * Feeds the archive to a tar Parser and yields its events in order.
   * After each chunk of input, events are drained until the parser asks
   * for more input by returning `undefined` from `next()`.
   */
  private async *parseEvents(): AsyncGenerator<tar.ParseEvent> {
    const parser = new tar.Parser();
    for await (const chunk of this.archiveChunks()) {
      parser.push(chunk);
      let event = parser.next();
      while (event !== undefined) {
        yield event;
        if (event.type === "end") return;
        event = parser.next();
      }
    }
    parser.end();
    let event = parser.next();
    while (event !== undefined) {
      yield event;
      if (event.type === "end") return;
      event = parser.next();
    }
  }

  async *listEntries(): AsyncGenerator<ArchiveEntry> {
    for await (const event of this.parseEvents()) {
      if (event.type === "entry") {
        yield {
          path: event.entry.path,
          type: event.entry.type === "Directory" ? "directory" : "file",
          size: event.entry.size,
        };
      }
    }
  }

  async getContent(path: string): Promise<Buffer> {
    const stream = await this.getStream(path);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks);
  }

  async getStream(path: string): Promise<Readable> {
    const events = this.parseEvents();
    let step = await events.next();
    while (!step.done) {
      const event = step.value;
      if (event.type === "entry" && TarAdapter.pathMatches(event.entry.path, path)) {
        // The entry is found: hand the caller a stream fed by the body
        // events that follow, up to this entry's end.
        const body = (async function* () {
          let bodyStep = await events.next();
          while (!bodyStep.done) {
            const bodyEvent = bodyStep.value;
            if (bodyEvent.type === "body") {
              // Body data is a view into the parser's current input
              // chunk, so copy it before pulling the next event.
              yield Buffer.from(bodyEvent.data);
            } else if (bodyEvent.type === "entryEnd" || bodyEvent.type === "end") {
              return;
            }
            bodyStep = await events.next();
          }
        })();
        const stream = Readable.from(body);
        stream.on("close", () => {
          void events.return(undefined);
        });
        return stream;
      }
      if (event.type === "end") break;
      step = await events.next();
    }
    await events.return(undefined);
    throw new Error(`File not found in tar: ${path}`);
  }

  /**
   * Whether an entry's stored path identifies the requested path. Tar
   * paths are often relative and may carry a `./` prefix; a requested
   * path may in turn carry a leading slash.
   */
  private static pathMatches(entryPath: string, path: string): boolean {
    return (
      entryPath === path ||
      entryPath === `./${path}` ||
      entryPath === path.replace(/^\//, "")
    );
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }
}
