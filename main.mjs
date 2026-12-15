// Fastest nested JSON flattener to dotted CSV.
//
// Reads the one JSON file in /input (an array of objects) and writes the
// flattened CSV table to /output: nested plain objects become dotted
// column names, arrays stay compact JSON strings, null/missing fields are
// empty cells, columns are sorted in JavaScript's default string order,
// and a field is quoted exactly when it holds a comma, a double quote, a
// line feed or a carriage return (inner quotes doubled). Every line ends
// with one LF, the header line included.
//
// Optional argv[2]/argv[3] override the input/output paths for local runs.
//
// Speed notes: JSON.parse does the decoding; a first walk only registers
// column names, a second walk emits each row and drops it, so no table of
// cells is ever retained. Per-prefix caches map a key straight to its
// column index (or child prefix), so repeated row shapes never rebuild or
// re-hash a full dotted name. Narrow tables emit through a fixed-size
// cell array and join; wide sparse tables emit sorted (rank, cell) pairs
// with prebuilt comma runs for the gaps. Output is flushed in chunks.
import { readdirSync, readFileSync, mkdirSync, openSync, writeSync, closeSync } from 'node:fs';

const NEEDS_QUOTE = /[",\n\r]/;

function escapeField(s) {
  if (!NEEDS_QUOTE.test(s)) return s;
  if (s.indexOf('"') < 0) return '"' + s + '"';
  return '"' + s.replaceAll('"', '""') + '"';
}

// Column registry plus per-prefix key caches. Null-prototype objects so
// keys like __proto__ and constructor behave as plain names.
const colNames = [];
const colIndex = Object.create(null);
const leafMaps = Object.create(null); // prefix -> { key: column index }
const childMaps = Object.create(null); // prefix -> { key: child prefix }
leafMaps[''] = Object.create(null);
childMaps[''] = Object.create(null);

function childPrefix(prefix, key) {
  const map = childMaps[prefix];
  let child = map[key];
  if (child === undefined) {
    child = prefix === '' ? key : prefix + '.' + key;
    map[key] = child;
    if (leafMaps[child] === undefined) {
      leafMaps[child] = Object.create(null);
      childMaps[child] = Object.create(null);
    }
  }
  return child;
}

// First walk: register every leaf column name, touching no cell text.
function collect(obj, prefix) {
  const leafMap = leafMaps[prefix];
  for (const key in obj) {
    const value = obj[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      collect(value, childPrefix(prefix, key));
      continue;
    }
    if (leafMap[key] === undefined) {
      const name = prefix === '' ? key : prefix + '.' + key;
      let idx = colIndex[name];
      if (idx === undefined) {
        idx = colNames.length;
        colIndex[name] = idx;
        colNames.push(name);
      }
      leafMap[key] = idx;
    }
  }
}

let rank; // column index -> position in the sorted header

function cellText(value, t) {
  if (t === 'string') return escapeField(value);
  if (t === 'object') return value === null ? '' : escapeField(JSON.stringify(value));
  return String(value); // number / boolean: never needs quoting
}

// Second walk, sparse form: flat [rank, cell, rank, cell, ...] pairs.
function emitPairs(obj, prefix, pairs) {
  const leafMap = leafMaps[prefix];
  for (const key in obj) {
    const value = obj[key];
    const t = typeof value;
    if (t === 'object' && value !== null && !Array.isArray(value)) {
      emitPairs(value, childMaps[prefix][key], pairs);
      continue;
    }
    pairs.push(rank[leafMap[key]], cellText(value, t));
  }
}

// Second walk, dense form: cells placed straight into a fixed-size array.
function emitCells(obj, prefix, cells) {
  const leafMap = leafMaps[prefix];
  for (const key in obj) {
    const value = obj[key];
    const t = typeof value;
    if (t === 'object' && value !== null && !Array.isArray(value)) {
      emitCells(value, childMaps[prefix][key], cells);
      continue;
    }
    cells[rank[leafMap[key]]] = cellText(value, t);
  }
}

let inPath = process.argv[2];
let outPath = process.argv[3];
if (!inPath) {
  const name = readdirSync('/input').find((f) => f.endsWith('.in'));
  inPath = '/input/' + name;
  outPath = '/output/' + name.slice(0, -3) + '.out';
}

const rows = JSON.parse(readFileSync(inPath, 'utf8'));
for (let i = 0; i < rows.length; i++) collect(rows[i], '');

const sorted = colNames.slice().sort();
const rankOf = Object.create(null);
for (let i = 0; i < sorted.length; i++) rankOf[sorted[i]] = i;
rank = new Array(colNames.length);
for (let i = 0; i < colNames.length; i++) rank[i] = rankOf[colNames[i]];
const colCount = sorted.length;

const commas = new Array(colCount + 2);
for (let i = 0; i < commas.length; i++) commas[i] = ','.repeat(i);

let fd;
try {
  fd = openSync(outPath, 'w');
} catch {
  mkdirSync('/output', { recursive: true });
  fd = openSync(outPath, 'w');
}

// Flush output in chunks of a few thousand pieces: bounds the joined
// string (and the garbage it leaves) without paying a write per row.
const FLUSH_AT = 8192;
const pieces = [];
let header = '';
for (let i = 0; i < colCount; i++) {
  if (i > 0) header += ',';
  header += escapeField(sorted[i]);
}
pieces.push(header + '\n');

const dense = colCount <= 128;
for (let r = 0; r < rows.length; r++) {
  if (dense) {
    const cells = new Array(colCount);
    emitCells(rows[r], '', cells);
    rows[r] = null;
    pieces.push(cells.join(','), '\n');
  } else {
    const pairs = [];
    emitPairs(rows[r], '', pairs);
    rows[r] = null;
    // Insertion-sort the pairs by header rank (rows hold few fields
    // compared with the column count on this path).
    for (let i = 2; i < pairs.length; i += 2) {
      const rk = pairs[i];
      const cell = pairs[i + 1];
      let j = i - 2;
      while (j >= 0 && pairs[j] > rk) {
        pairs[j + 2] = pairs[j];
        pairs[j + 3] = pairs[j + 1];
        j -= 2;
      }
      pairs[j + 2] = rk;
      pairs[j + 3] = cell;
    }
    let pos = 0; // columns already emitted
    for (let i = 0; i < pairs.length; i += 2) {
      const rk = pairs[i];
      pieces.push(commas[rk - pos + (pos > 0 ? 1 : 0)], pairs[i + 1]);
      pos = rk + 1;
    }
    if (colCount > 0) {
      pieces.push(commas[colCount - pos - (pairs.length === 0 ? 1 : 0)]);
    }
    pieces.push('\n');
  }
  if (pieces.length > FLUSH_AT) {
    writeSync(fd, pieces.join(''));
    pieces.length = 0;
  }
}
writeSync(fd, pieces.join(''));
closeSync(fd);
