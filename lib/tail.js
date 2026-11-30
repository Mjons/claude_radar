'use strict';
// Incremental JSONL reader. Call read() repeatedly; it returns only the lines appended since the
// previous call. The first call starts near the end of the file so huge transcripts stay cheap.
const fs = require('fs');

const MAX_READ = 8 * 1024 * 1024; // most bytes pulled in per call
const MAX_LINE = 24 * 1024 * 1024; // a single line bigger than this is skipped

class Tail {
  constructor(file, opts) {
    this.file = file;
    this.initialBytes = (opts && opts.initialBytes) || 1024 * 1024;
    this.pos = null; // byte offset consumed so far
    this.rem = null; // Buffer holding an incomplete trailing line
    this.skipLine = false; // true while discarding the rest of an oversized / partial line
    this.size = 0;
    this.mtimeMs = 0;
    this.missing = false;
  }

  // Returns: null when the file does not exist, otherwise an array of parsed objects (possibly empty).
  read() {
    let st;
    try {
      st = fs.statSync(this.file);
    } catch (e) {
      this.missing = true;
      return null;
    }
    this.missing = false;
    this.mtimeMs = st.mtimeMs;
    if (this.pos === null) {
      this.pos = Math.max(0, st.size - this.initialBytes);
      this.skipLine = this.pos > 0; // we landed mid-line: drop up to the next newline
    } else if (st.size < this.pos) {
      // file was truncated or replaced: start over from the top
      this.pos = 0;
      this.rem = null;
      this.skipLine = false;
    }
    this.size = st.size;
    if (st.size === this.pos) return [];

    let start = this.pos;
    let len = st.size - start;
    if (len > MAX_READ) {
      start = st.size - MAX_READ;
      len = MAX_READ;
      this.rem = null;
      this.skipLine = true;
    }
    const buf = Buffer.allocUnsafe(len);
    let got = 0;
    let fd;
    try {
      fd = fs.openSync(this.file, 'r');
      got = fs.readSync(fd, buf, 0, len, start);
    } catch (e) {
      return [];
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch (e) { /* ignore */ }
      }
    }
    this.pos = start + got;
    let data = got === len ? buf : buf.subarray(0, got);
    if (this.rem) {
      data = Buffer.concat([this.rem, data]);
      this.rem = null;
    }

    const out = [];
    let from = 0;
    for (;;) {
      const nl = data.indexOf(10, from);
      if (nl === -1) break;
      if (this.skipLine) {
        this.skipLine = false;
      } else if (nl > from) {
        const line = data.toString('utf8', from, nl).trim();
        if (line) {
          try { out.push(JSON.parse(line)); } catch (e) { /* torn or non-JSON line */ }
        }
      }
      from = nl + 1;
    }
    if (from < data.length) {
      const rest = data.subarray(from);
      if (this.skipLine) {
        // still inside a line we are discarding
      } else if (rest.length > MAX_LINE) {
        this.skipLine = true;
      } else {
        this.rem = Buffer.from(rest);
      }
    }
    return out;
  }
}

// Parse the first `bytes` of a JSONL file (complete lines only).
function readHead(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(bytes);
    const got = fs.readSync(fd, buf, 0, bytes, 0);
    const text = buf.toString('utf8', 0, got);
    const lines = text.split('\n');
    if (got === bytes) lines.pop(); // last line may be cut off
    const out = [];
    for (const l of lines) {
      const t = l.trim();
      if (!t) continue;
      try { out.push(JSON.parse(t)); } catch (e) { /* ignore */ }
    }
    return out;
  } catch (e) {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (e) { /* ignore */ }
    }
  }
}

module.exports = { Tail, readHead };
