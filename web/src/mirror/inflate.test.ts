import { type Bytes, concat } from "../crypto/bytes";
import { SpecError } from "../spec/errors";
import { describe, expect, it } from "../test/runner";
import { type Inflater, inflate } from "./inflate";

async function collect(readable: ReadableStream<Uint8Array>): Promise<Bytes> {
  const chunks: Uint8Array[] = [];
  const reader = readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return concat(...chunks);
    }
    chunks.push(value);
  }
}

async function deflate(data: Uint8Array<ArrayBuffer>): Promise<Bytes> {
  const stream = new CompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  void writer.write(data).then(() => writer.close());

  return collect(stream.readable);
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SpecError) {
      return error.code;
    }
    throw error;
  }

  return undefined;
}

const text = new TextEncoder().encode("hello, mirror ".repeat(1000));

describe("inflate", () => {
  it("inflates one complete stream of the right length", async () => {
    const out = await inflate(await deflate(text), text.length);
    expect(out).toEqual(text);
  });

  it("is content.length_mismatch when the stream ends short", async () => {
    expect(await codeOf(inflate(await deflate(text), text.length + 1))).toBe("content.length_mismatch");
  });

  it("is content.length_mismatch when the output is one byte over", async () => {
    expect(await codeOf(inflate(await deflate(text), text.length - 1))).toBe("content.length_mismatch");
  });

  it("is content.inflate_failed for invalid data", async () => {
    expect(await codeOf(inflate(new Uint8Array(40).fill(0xff), 100))).toBe("content.inflate_failed");
  });

  it("is content.inflate_failed for a stream cut before its final block", async () => {
    const packed = await deflate(text);
    expect(await codeOf(inflate(packed.slice(0, packed.length - 3), text.length))).toBe("content.inflate_failed");
  });

  it("is content.inflate_failed for bytes after the final block", async () => {
    const packed = await deflate(text);
    expect(await codeOf(inflate(concat(packed, Uint8Array.of(0)), text.length))).toBe("content.inflate_failed");
    expect(await codeOf(inflate(concat(packed, packed), text.length))).toBe("content.inflate_failed");
  });

  it("is content.length_mismatch for an empty stream when bytes were expected", async () => {
    expect(await codeOf(inflate(await deflate(new Uint8Array(0)), 2))).toBe("content.length_mismatch");
  });
});

describe("inflate against a decompression bomb", () => {
  it("stops at the cap: a 1 MiB header over 50 MiB of output is length_mismatch, and the reader holds little", async () => {
    const mib = 1024 * 1024;
    const bomb = await deflate(new Uint8Array(50 * mib));
    expect(bomb.length < mib).toBe(true);

    let delivered = 0;
    let largestChunk = 0;
    const makeInflater = (): Inflater => {
      const real = new DecompressionStream("deflate-raw");
      // A counting reader: every byte the inflater reads from the stream passes through here.
      const counted = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>(
        {
          transform(chunk, controller) {
            delivered += chunk.length;
            largestChunk = Math.max(largestChunk, chunk.length);
            controller.enqueue(chunk);
          },
        },
        undefined,
        { highWaterMark: 0 },
      );
      void real.readable.pipeTo(counted.writable).catch(() => undefined);

      return { writable: real.writable, readable: counted.readable };
    };

    const code = await codeOf(inflate(bomb, mib, { makeInflater }));
    expect(code).toBe("content.length_mismatch");
    // The reader never took more than the cap plus one chunk (the chunk that crossed the cap). The
    // counting stage sits ahead of the reader and may pass one more chunk through before the
    // cancel reaches it, so allow for that second chunk.
    expect(largestChunk > 0).toBe(true);
    expect(delivered >= mib + 1).toBe(true);
    expect(delivered <= mib + 1 + 2 * largestChunk).toBe(true);
    expect(delivered < 50 * mib / 4).toBe(true);
  });

  it("also stops when the stream would fail after the cap", async () => {
    const packed = await deflate(new Uint8Array(4 * 1024 * 1024));
    const broken = packed.slice(0, packed.length - 2);
    expect(await codeOf(inflate(broken, 1000))).toBe("content.length_mismatch");
  });
});
