import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withCodSpeed } from '@codspeed/tinybench-plugin';
import { Bench } from 'tinybench';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FeedMe = require(path.resolve(__dirname, '..'));

const assetsDir = path.resolve(__dirname, '../test/assets');
const rss2 = fs.readFileSync(path.join(assetsDir, 'rss2.xml'), 'utf8');
const atom = fs.readFileSync(path.join(assetsDir, 'atom.xml'), 'utf8');
const rdf = fs.readFileSync(path.join(assetsDir, 'rdf.xml'), 'utf8');
const jsonFeed = fs.readFileSync(
  path.join(assetsDir, 'jsonfeed.org.json'),
  'utf8',
);

const CHUNK_SIZE = 4096;
const toChunks = (str) => {
  const chunks = [];
  for (let i = 0; i < str.length; i += CHUNK_SIZE) {
    chunks.push(str.slice(i, i + CHUNK_SIZE));
  }
  return chunks;
};

const rdfChunks = toChunks(rdf);
const jsonFeedChunks = toChunks(jsonFeed);

const parseFeed = (input, buffer) => {
  const parser = new FeedMe(buffer);
  let items = 0;
  if (!buffer) {
    parser.on('item', () => {
      items++;
    });
  }
  parser.write(input);
  parser.end();
  return buffer ? parser.done() : items;
};

const parseChunks = (chunks) =>
  new Promise((resolve, reject) => {
    const parser = new FeedMe(false);
    let items = 0;
    parser.on('item', () => {
      items++;
    });
    parser.on('error', reject);
    parser.on('finish', () => resolve(items));
    for (let i = 0; i < chunks.length; i++) {
      parser.write(chunks[i]);
    }
    parser.end();
  });

const useCodSpeed = process.argv.includes('--codspeed');
const bench = useCodSpeed
  ? withCodSpeed(new Bench())
  : new Bench({ time: 200 });

bench.add('rss2.xml (buffered)', () => parseFeed(rss2, true));
bench.add('atom.xml (buffered)', () => parseFeed(atom, true));
bench.add('rdf.xml 72KB (streaming)', () => parseFeed(rdf, false));
bench.add('rdf.xml 72KB (buffered)', () => parseFeed(rdf, true));
bench.add('rdf.xml 72KB (chunked 4KB)', () => parseChunks(rdfChunks));
bench.add('jsonfeed.org.json 123KB (streaming)', () =>
  parseFeed(jsonFeed, false),
);
bench.add('jsonfeed.org.json 123KB (buffered)', () =>
  parseFeed(jsonFeed, true),
);
bench.add('jsonfeed.org.json 123KB (chunked 4KB)', () =>
  parseChunks(jsonFeedChunks),
);

await bench.run();
console.table(bench.table());
