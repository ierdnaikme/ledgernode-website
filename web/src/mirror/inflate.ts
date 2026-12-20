// Inflates the envelope's content with the browser's own DEFLATE (envelope.md section 5 and step
// 10, spec README decided item 29). The output is capped at content_length + 1 bytes: the reader
// stops and cancels the stream the moment the cap is reached, so a decompression bomb never gets
// further than one chunk past it. No window, no document.

import { type Bytes, concat } from "../crypto/bytes";
import { SpecError } from "../spec/errors";

/** A stream pair that inflates raw DEFLATE. The default is DecompressionStream("deflate-raw"). */
export interface Inflater {
  writable: WritableStream<Uint8Array<ArrayBuffer>>;
  readable: ReadableStream<Uint8Array<ArrayBuffer>>;
}

export interface InflateOptions {
  /** Replaces the inflater. For tests that count what the reader consumes. */
  makeInflater?: () => Inflater;
}

/**
 * Inflates exactly one complete DEFLATE stream whose output must be contentLength bytes.
 * - Output that reaches contentLength + 1 bytes is content.length_mismatch, even if the stream
 *   would fail later.
 * - Invalid data, a stream that ends before its final block and bytes after the final block are
 *   content.inflate_failed (DecompressionStream reports all three as a stream error).
 * - A valid stream that ends short is content.length_mismatch.
 */
export async function inflate(compressed: Bytes, contentLength: number, options: InflateOptions = {}): Promise<Bytes> {
  const limit = contentLength + 1;
  const inflater = options.makeInflater ? options.makeInflater() : new DecompressionStream("deflate-raw");
  const writer = inflater.writable.getWriter();
  // The write finishes only as the reader drains the stream, so it must not be awaited first. Its
  // failure is the same failure the reader sees, or the result of our own cancel.
  const writing = writer.write(compressed).then(() => writer.close());
  writing.catch(() => undefined);

  const reader = inflater.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.length;
      if (total >= limit) {
        // Stop now: cancel the stream and drop what it still has.
        await reader.cancel().catch(() => undefined);
        throw new SpecError("content.length_mismatch", `output reaches ${limit} bytes, the header says ${contentLength}`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof SpecError) {
      throw error;
    }
    throw new SpecError("content.inflate_failed", "the content is not one complete DEFLATE stream", { cause: error });
  }
  if (total !== contentLength) {
    throw new SpecError("content.length_mismatch", `inflated ${total} bytes, the header says ${contentLength}`);
  }

  return concat(...chunks);
}
