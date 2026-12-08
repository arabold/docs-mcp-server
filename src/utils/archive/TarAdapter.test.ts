import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TarAdapter } from "./TarAdapter";

/**
 * Minimal ustar writer for fixtures. The fixture bytes are built by hand so
 * they mean exactly the same thing under any version of the tar library —
 * the adapter's behaviour is pinned against a fixed archive, not against
 * whatever the current tar writer happens to emit.
 */
function tarHeader(name: string, size: number, typeflag: string): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.write("        ", 148, 8, "ascii"); // checksum placeholder (spaces)
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

interface FixtureEntry {
  name: string;
  content?: string;
  data?: Buffer;
  directory?: boolean;
}

function buildTar(entries: FixtureEntry[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.directory
      ? Buffer.alloc(0)
      : (entry.data ?? Buffer.from(entry.content ?? "", "utf8"));
    chunks.push(tarHeader(entry.name, data.length, entry.directory ? "5" : "0"));
    if (data.length > 0) {
      chunks.push(data);
      const remainder = data.length % 512;
      if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0)); // end-of-archive marker
  return Buffer.concat(chunks);
}

const FIXTURE_ENTRIES: FixtureEntry[] = [
  { name: "docs/", directory: true },
  { name: "docs/readme.txt", content: "hello tar\n" },
  { name: "./prefixed.txt", content: "prefixed" },
  { name: "plain.txt", content: "plain content" },
];

describe("TarAdapter", () => {
  let adapter: TarAdapter;
  let gzipAdapter: TarAdapter;
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tar-adapter-test-"));
    const filePath = path.join(tmpDir, "fixture.tar");
    fs.writeFileSync(filePath, buildTar(FIXTURE_ENTRIES));
    adapter = new TarAdapter(filePath);
    const gzipPath = path.join(tmpDir, "fixture.tgz");
    fs.writeFileSync(gzipPath, zlib.gzipSync(buildTar(FIXTURE_ENTRIES)));
    gzipAdapter = new TarAdapter(gzipPath);
  });

  afterAll(async () => {
    await adapter.close();
    await gzipAdapter.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("lists entries with their paths, types, and sizes", async () => {
    const entries = [];
    for await (const entry of adapter.listEntries()) {
      entries.push(entry);
    }
    expect(entries).toEqual([
      { path: "docs/", type: "directory", size: 0 },
      { path: "docs/readme.txt", type: "file", size: 10 },
      { path: "./prefixed.txt", type: "file", size: 8 },
      { path: "plain.txt", type: "file", size: 13 },
    ]);
  });

  it("reads a single entry's content as a buffer", async () => {
    const content = await adapter.getContent("docs/readme.txt");
    expect(content.toString("utf8")).toBe("hello tar\n");
  });

  it("streams a single entry's content", async () => {
    const stream = await adapter.getStream("docs/readme.txt");
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    expect(Buffer.concat(chunks).toString("utf8")).toBe("hello tar\n");
  });

  it("finds an entry stored with a ./ prefix by its bare path", async () => {
    const content = await adapter.getContent("prefixed.txt");
    expect(content.toString("utf8")).toBe("prefixed");
  });

  it("finds an entry when the requested path has a leading slash", async () => {
    const content = await adapter.getContent("/plain.txt");
    expect(content.toString("utf8")).toBe("plain content");
  });

  it("rejects a content request for an entry that is not in the archive", async () => {
    await expect(adapter.getContent("missing.txt")).rejects.toThrow(
      "File not found in tar: missing.txt",
    );
  });

  it("rejects a stream request for an entry that is not in the archive", async () => {
    await expect(adapter.getStream("missing.txt")).rejects.toThrow(
      "File not found in tar: missing.txt",
    );
  });

  it("lists the same entries from the gzipped form of the archive", async () => {
    const entries = [];
    for await (const entry of gzipAdapter.listEntries()) {
      entries.push(entry);
    }
    expect(entries).toEqual([
      { path: "docs/", type: "directory", size: 0 },
      { path: "docs/readme.txt", type: "file", size: 10 },
      { path: "./prefixed.txt", type: "file", size: 8 },
      { path: "plain.txt", type: "file", size: 13 },
    ]);
  });

  it("reads entry content from the gzipped form of the archive", async () => {
    const content = await gzipAdapter.getContent("docs/readme.txt");
    expect(content.toString("utf8")).toBe("hello tar\n");
  });

  it("lists every entry of a gzipped archive whose compressed form spans multiple read chunks", async () => {
    // Regression pin: the gzipped archive's compressed bytes (~256 KiB of
    // incompressible data) far exceed the first 64 KiB read chunk. The
    // whole compressed stream must reach gunzip; feeding it only the
    // first chunk and then stalling leaves the listing hanging forever.
    // The bytes are a SHA-256 hash chain over a fixed seed, so the
    // fixture is incompressible yet means exactly the same thing on
    // every run, like the hand-built headers above.
    let block = crypto.createHash("sha256").update("bulk-fixture").digest();
    const nextBytes = (length: number): Buffer => {
      const out: Buffer[] = [];
      let remaining = length;
      while (remaining > 0) {
        block = crypto.createHash("sha256").update(block).digest();
        const take = Math.min(remaining, block.length);
        out.push(block.subarray(0, take));
        remaining -= take;
      }
      return Buffer.concat(out);
    };
    const bulk: FixtureEntry[] = [];
    for (let i = 0; i < 4; i++) {
      bulk.push({ name: `bulk/blob-${i}.bin`, data: nextBytes(65536) });
    }
    const gzipped = zlib.gzipSync(buildTar(bulk));
    // Guard the pin: if a future edit lets the fixture compress below
    // one read chunk, the regression it covers can no longer occur.
    expect(gzipped.length).toBeGreaterThan(65536);
    const gzipPath = path.join(tmpDir, "bulk.tgz");
    fs.writeFileSync(gzipPath, gzipped);
    const bulkGzipAdapter = new TarAdapter(gzipPath);
    const entries = [];
    for await (const entry of bulkGzipAdapter.listEntries()) {
      entries.push(entry);
    }
    expect(entries).toEqual(
      bulk.map((entry) => ({
        path: entry.name,
        type: "file",
        size: 65536,
      })),
    );
    await bulkGzipAdapter.close();
  });

  it("lists a large gzipped archive without accumulating gunzip error listeners", async () => {
    // Regression pin: feeding gunzip waits on `drain` once per read
    // chunk, and each wait used to leave its `error` listener behind,
    // so a large archive accumulated one listener per chunk and Node
    // reported a possible memory leak (MaxListenersExceededWarning)
    // after the tenth. The fixture is gzipped at level 0 (stored), so
    // its compressed form keeps the full ~1 MiB size and spans many
    // read chunks whatever the entry bytes are.
    const big: FixtureEntry[] = [
      { name: "bulk/big.bin", data: Buffer.alloc(1024 * 1024, 0) },
    ];
    const gzipped = zlib.gzipSync(buildTar(big), { level: 0 });
    // Guard the pin: the compressed form must span well over ten read
    // chunks, or the leak this covers can no longer occur.
    expect(gzipped.length).toBeGreaterThan(11 * 65536);
    const gzipPath = path.join(tmpDir, "big.tgz");
    fs.writeFileSync(gzipPath, gzipped);
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      warnings.push(warning);
    };
    process.on("warning", onWarning);
    try {
      const bigAdapter = new TarAdapter(gzipPath);
      const entries = [];
      for await (const entry of bigAdapter.listEntries()) {
        entries.push(entry);
      }
      await bigAdapter.close();
      expect(entries).toEqual([
        { path: "bulk/big.bin", type: "file", size: 1024 * 1024 },
      ]);
      // Warnings are delivered asynchronously; give the event a tick
      // to arrive before checking for it.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(warnings.map((warning) => warning.name)).not.toContain(
        "MaxListenersExceededWarning",
      );
    } finally {
      process.off("warning", onWarning);
    }
  });

  it("lists every entry of a multi-chunk archive for a slow consumer", async () => {
    // Regression pin: the archive spans several read chunks, and the
    // consumer pauses between entries. No chunk may be lost while the
    // consumer is paused. The pause is 1 ms: long enough for a flowing
    // producer to outrun the consumer and drop chunks (the failure this
    // pins), short enough to keep the test inside the 100 ms unit-test
    // budget in AGENTS.md.
    const many: FixtureEntry[] = [];
    for (let i = 0; i < 40; i++) {
      many.push({ name: `bulk/file-${i}.txt`, content: "x".repeat(8192) });
    }
    const bulkPath = path.join(tmpDir, "bulk.tar");
    fs.writeFileSync(bulkPath, buildTar(many));
    const bulkAdapter = new TarAdapter(bulkPath);
    const paths: string[] = [];
    for await (const entry of bulkAdapter.listEntries()) {
      paths.push(entry.path);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(paths).toEqual(many.map((entry) => entry.name));
    await bulkAdapter.close();
  });
});
