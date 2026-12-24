import type { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import {
  type QualifiedAttribute,
  type QualifiedTag,
  type SAXParser,
  default as sax,
  type Tag,
} from 'sax';
import type { Feed, Parser } from './parser';

type XMLAttribute = {
  text?: string;
  [key: string]: string | QualifiedAttribute | undefined;
};
type XMLObject =
  | string
  | XMLAttribute
  | {
      [key: string]: string | XMLObject | XMLObject[];
    };
type XMLAny = {
  [key: string]: XMLObject | XMLObject[];
};
type XMLRoot = {
  type?: string;
  text?: string;
  item?: XMLObject | XMLObject[];
  entry?: XMLObject | XMLObject[];
  [key: string]: string | XMLObject | XMLObject[] | XMLAny | undefined;
};

const WHITESPACE_INDENT_RE = /^\n(?:(?: {2})+|(?: {3})+|\t+)$/;
const LINE_INDENT_RE = /^((?: {3})+|(?: {2})+|(?: {4})+|(?:\t)+)$/;

/**
 * Convert simple XML elements into text values. Elements with no content
 * become an empty string, including typed empty text elements such as
 * `<summary type="text"></summary>`.
 */
const cleanObj = (obj: XMLAttribute) => {
  let keys = 0;
  for (const _ in obj) {
    if (++keys > 2) break;
  }
  const hasOnlyTypeAttribute = keys === 1 && obj.type != null;
  if (obj.text != null) {
    // If this tag has text, trim it.
    obj.text = trimIndent(obj.text);

    if (keys === 1 || (keys === 2 && obj.type != null)) {
      return obj.text;
    }
  } else if (keys === 0 || hasOnlyTypeAttribute) {
    return '';
  }
  return obj;
};

/**
 * Trims the indent from text that sax-js emits. Some xml feeds will
 * add indent to multiline text. Example:
 *
 *     <item>
 *       The big brown fox
 *       jumped over the lazy dog
 *     </item>
 */
const trimIndent = (str: string) => {
  // Indented multiline text always starts with a newline.
  if (str.charCodeAt(0) !== 10) {
    return str;
  }

  const split = str.split('\n');
  const rs = LINE_INDENT_RE.exec(split[split.length - 1]);
  if (rs) {
    // Remove the empty first line and whitespace-only last line.
    split.shift();
    split.pop();

    const wholeindent = rs[0] + rs[1];

    // Remove indent from beginning of every line.
    for (let i = 0, l = split.length; i < l; i++) {
      const s = split[i];
      if (!s.startsWith(wholeindent)) {
        return str;
      }
      split[i] = s.slice(wholeindent.length);
    }

    return split.join('\n');
  }

  return str;
};

/**
 * Parses an RSS/Atom feed.
 *
 * @param buffer If true, will buffer entire object.
 */
export default class XMLFeedParser implements Parser {
  private _buffer: boolean;
  private _parser: SAXParser;
  private _decoder = new StringDecoder('utf8');
  private _endsWithCR = false;
  private _root: XMLRoot;
  private _obj: XMLAny;

  constructor(buffer: boolean, emitter: EventEmitter) {
    this._buffer = buffer;
    const parser = sax.parser(false, { lowercase: true });
    this._parser = parser;
    const stack: {
      obj: XMLObject;
      key: string;
      i?: number;
    }[] = [];
    this._root = this._obj = {};

    // First start listening for the root tag.
    const openf1 = (node: Tag | QualifiedTag) => {
      if (node.name === 'channel' || node.name === 'feed') {
        if (node.name === 'feed') {
          const type = 'atom';
          this._root.type = type;
          emitter.emit('type', type);
        }
        parser.ontext = ontext;
        parser.oncdata = ontext;
        parser.onopentag = onopentag;
        parser.onclosetag = onclosetag;
      } else if (node.name === 'rss' || node.name === 'rdf:rdf') {
        const type = `rss ${node.attributes.version || '1.0'}`;
        this._root.type = type;
        emitter.emit('type', type);
      } else {
        parser.onopentag = undefined as unknown as typeof openf1;
        emitter.emit('error', new Error('Feed type not recognized'));
      }
    };
    parser.onopentag = openf1;
    parser.onerror = (err: Error) => {
      emitter.emit('error', err);
    };

    const ontext = (text: string) => {
      // Make sure text events are text and not just whitespace.
      if (text.charCodeAt(0) === 10 && WHITESPACE_INDENT_RE.test(text)) {
        return;
      }
      const obj = this._obj as XMLAttribute;
      obj.text = obj.text == null ? text : obj.text + text;
    };

    // After the root is found, start storing the rest of the document.
    const onopentag = (node: Tag | QualifiedTag) => {
      const key = node.name;
      let i: number | undefined;

      if (this._obj[key]) {
        if (!Array.isArray(this._obj[key])) {
          this._obj[key] = [this._obj[key], node.attributes] as XMLObject[];
          i = 1;
        } else {
          i = (this._obj[key] as XMLObject[]).push(node.attributes) - 1;
        }
      } else {
        this._obj[key] = node.attributes;
      }

      stack.push({ obj: this._obj, key, i });
      this._obj = node.attributes as XMLAny;
    };

    const onclosetag = () => {
      const parent = stack.pop();
      if (!parent) {
        return;
      }

      this._obj = parent.obj as XMLAny;
      const key = parent.key;
      let data: string | XMLAttribute;
      if (parent.i !== undefined) {
        data = cleanObj((this._obj[key] as XMLAttribute[])[parent.i]);
        (this._obj[key] as XMLObject[])[parent.i] = data as XMLObject;
      } else {
        data = cleanObj(this._obj[key] as XMLAttribute);
        this._obj[key] = data;
      }

      if (!stack.length) {
        const skey = key === 'entry' || key === 'items' ? 'item' : key;
        // Some feeds will contain a summary of items at the top.
        // Ignore this.
        if (key !== 'items' || Array.isArray(data)) {
          emitter.emit(skey, data);
          if (!this._buffer) {
            delete this._obj[key];
          }
        }
      }
    };
  }

  /**
   * Turns `\r\n` and `\r` into `\n`, as XML parsers have to do and sax does not.
   * A `\r\n` can be split between two chunks.
   *
   * @see https://www.w3.org/TR/xml/#sec-line-ends
   */
  private _normalizeLineEnds(str: string) {
    if (!str) {
      return str;
    }
    const start = this._endsWithCR && str.charCodeAt(0) === 10 ? 1 : 0;
    this._endsWithCR = str.charCodeAt(str.length - 1) === 13;
    return str.slice(start).replace(/\r\n?/g, '\n');
  }

  write(chunk: Buffer) {
    this._parser.write(this._normalizeLineEnds(this._decoder.write(chunk)));
  }

  end() {
    this._parser.write(this._normalizeLineEnds(this._decoder.end())).close();
  }

  // Called when done parsing the document.
  // Returns entire document in object form.
  done() {
    if (!this._buffer) {
      return;
    }
    let items: XMLObject | XMLObject[];
    if (this._root.item != null) {
      items = this._root.item;
      delete this._root.item;
    } else if (this._root.entry != null) {
      items = this._root.entry;
      delete this._root.entry;
    } else {
      items = [];
    }
    if (!Array.isArray(items)) {
      items = [items];
    }
    this._root.items = items;
    delete this._root.text;
    return this._root as Feed;
  }
}
