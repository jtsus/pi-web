import { readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

export interface ByteRange {
  start: number;
  end: number;
}

export interface JsonStringRange extends ByteRange {
  escaped: boolean;
}

const CHUNK_BYTES = 64 * 1024;
const MAX_JSON_DEPTH = 256;
const STRING_RUN = /[^"\\\x00-\x1f]*/y;

export class InvalidTranscriptJson extends Error {}

/** One shared buffer for a scan or a set of positioned reads over an open file. */
export class TranscriptBytes {
  private readonly chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  private start = -1;
  private length = 0;
  private latin1: string | undefined;

  constructor(private readonly fd: number, readonly size: number) {}

  private load(at: number): void {
    if (at >= this.start && at < this.start + this.length) return;
    this.start = at;
    this.length = readSync(this.fd, this.chunk, 0, Math.min(CHUNK_BYTES, this.size - at), at);
    this.latin1 = undefined;
    if (this.length === 0) throw new Error("Session transcript shortened during read");
  }

  byte(at: number): number {
    if (at >= this.size) return -1;
    this.load(at);
    return this.chunk[at - this.start];
  }

  /** Skip runs of ordinary string bytes in native code, even in multi-MB base64 strings. */
  stringRun(at: number, end: number): Buffer {
    if (at >= end) return this.chunk.subarray(0, 0);
    this.load(at);
    const from = at - this.start;
    this.latin1 ??= this.chunk.toString("latin1", 0, this.length);
    STRING_RUN.lastIndex = from;
    STRING_RUN.test(this.latin1);
    return this.chunk.subarray(from, Math.min(STRING_RUN.lastIndex, end - this.start));
  }

  afterLine(at: number): number {
    while (at < this.size) {
      this.load(at);
      const lf = this.chunk.subarray(0, this.length).indexOf(0x0a, at - this.start);
      if (lf !== -1) return this.start + lf + 1;
      at = this.start + this.length;
    }
    return this.size;
  }

  read({ start, end }: ByteRange): Buffer {
    if (end > this.size || end < start) throw new Error("Invalid session transcript byte range");
    if (start >= this.start && end <= this.start + this.length) {
      return this.chunk.subarray(start - this.start, end - this.start);
    }
    const result = Buffer.allocUnsafe(end - start);
    let length = 0;
    while (length < result.length) {
      const read = readSync(this.fd, result, length, result.length - length, start + length);
      if (read === 0) throw new Error("Session transcript shortened during read");
      length += read;
    }
    return result;
  }
}

function isDigit(byte: number): boolean {
  return byte >= 0x30 && byte <= 0x39;
}

function isHex(byte: number): boolean {
  return isDigit(byte) || (byte | 32) >= 0x61 && (byte | 32) <= 0x66;
}

/** Select fields out of a JSONL row without constructing the other values. */
export class TranscriptJson {
  private depth = 0;

  constructor(readonly bytes: TranscriptBytes, public offset: number, readonly end = bytes.size) {}

  private next(): number {
    return this.offset < this.end ? this.bytes.byte(this.offset) : -1;
  }

  peek(): number {
    // LF is not whitespace here: it bounds a single JSONL record, including
    // recovery from a bad/torn object. CRLF works like SDK line.trim().
    let byte = this.next();
    while (byte === 0x20 || byte === 0x09 || byte === 0x0d) {
      this.offset++;
      byte = this.next();
    }
    return byte;
  }

  private expect(byte: number): void {
    if (this.next() !== byte) throw new InvalidTranscriptJson();
    this.offset++;
  }

  private sequence(close: number, visit: (index: number) => void): void {
    if (++this.depth > MAX_JSON_DEPTH) throw new InvalidTranscriptJson();
    this.offset++;
    if (this.peek() !== close) {
      let i = 0;
      while (true) {
        visit(i++);
        if (this.peek() === close) break;
        this.expect(0x2c);
      }
    }
    this.offset++;
    this.depth--;
  }

  object(visit?: (key: string) => void): boolean {
    if (this.peek() !== 0x7b) {
      this.skip();
      return false;
    }
    this.sequence(0x7d, () => {
      if (this.peek() !== 0x22) throw new InvalidTranscriptJson();
      const key = this.stringToken();
      this.peek();
      this.expect(0x3a);
      // An overlong field name cannot match any selected key.
      const name = visit ? this.decode(key, 512) : undefined;
      if (name !== undefined) visit!(name);
      else this.skip();
    });
    return true;
  }

  array(visit?: (index: number) => void): boolean {
    if (this.peek() !== 0x5b) {
      this.skip();
      return false;
    }
    this.sequence(0x5d, visit ?? (() => this.skip()));
    return true;
  }

  string(visit?: (chunk: string) => boolean): JsonStringRange | undefined {
    if (this.peek() === 0x22) return this.stringToken(visit);
    this.skip();
    return undefined;
  }

  private stringToken(visit?: (chunk: string) => boolean): JsonStringRange {
    const start = this.offset++;
    let escaped = false;
    let decoder = visit ? new StringDecoder("utf8") : undefined;
    const emit = (chunk: string) => {
      if (chunk && visit && !visit(chunk)) {
        visit = undefined;
        decoder = undefined;
      }
    };
    while (this.offset < this.end) {
      const run = this.bytes.stringRun(this.offset, this.end);
      if (run.length > 0) {
        this.offset += run.length;
        if (decoder) emit(decoder.write(run));
        continue;
      }
      const byte = this.next();
      if (byte === 0x22) {
        if (decoder) emit(decoder.end());
        return { start, end: ++this.offset, escaped };
      }
      if (byte !== 0x5c) throw new InvalidTranscriptJson();
      if (decoder) emit(decoder.end());
      const escape = this.offset++;
      const code = this.next();
      // Don't step over the row delimiter on a malformed escape: recovery
      // must start at this line's LF, not skip the next valid line.
      if (code < 0 || !'"\\/bfnrtu'.includes(String.fromCharCode(code))) {
        throw new InvalidTranscriptJson();
      }
      this.offset++;
      if (code === 0x75) {
        for (let i = 0; i < 4; i++) {
          if (!isHex(this.next())) throw new InvalidTranscriptJson();
          this.offset++;
        }
      }
      escaped = true;
      if (visit) emit(JSON.parse(`"${this.bytes.read({ start: escape, end: this.offset }).toString("ascii")}"`) as string);
    }
    throw new InvalidTranscriptJson();
  }

  decode(range: JsonStringRange, maxBytes: number): string | undefined {
    if (range.end - range.start > maxBytes) return undefined;
    return JSON.parse(this.bytes.read(range).toString("utf8")) as string;
  }

  value(): ByteRange {
    const start = this.offset;
    this.skip();
    return { start, end: this.offset };
  }

  scalar(maxBytes = 4096): unknown {
    const byte = this.peek();
    const range = this.value();
    if (byte === 0x7b || byte === 0x5b || range.end - range.start > maxBytes) return undefined;
    return this.parse(range);
  }

  parse(range: ByteRange, maxBytes = Infinity): unknown {
    if (range.end - range.start > maxBytes) return undefined;
    return JSON.parse(this.bytes.read(range).toString("utf8")) as unknown;
  }

  skip(): void {
    const byte = this.peek();
    switch (byte) {
      case 0x22: this.stringToken(); return;
      case 0x7b: this.object(); return;
      case 0x5b: this.array(); return;
      case 0x74: for (const c of "true") this.expect(c.charCodeAt(0)); return;
      case 0x66: for (const c of "false") this.expect(c.charCodeAt(0)); return;
      case 0x6e: for (const c of "null") this.expect(c.charCodeAt(0)); return;
    }
    if (byte === 0x2d) this.offset++;
    if (this.next() === 0x30) this.offset++;
    else this.digits();
    if (this.next() === 0x2e) {
      this.offset++;
      this.digits();
    }
    if ((this.next() | 32) === 0x65) {
      this.offset++;
      if (this.next() === 0x2b || this.next() === 0x2d) this.offset++;
      this.digits();
    }
  }

  private digits(): void {
    if (!isDigit(this.next())) throw new InvalidTranscriptJson();
    do { this.offset++; } while (isDigit(this.next()));
  }
}
