import type { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { type CParser, default as clarinet } from 'clarinet';
import type { Feed, Parser } from './parser';

type JSONValue = string | boolean | null;
type JSONObject = {
  [key: string]: JSONValue | JSONObject | JSONObject[];
};
type JSONArray = JSONObject[];
type JSONAny = JSONObject | JSONArray;
type JSONRoot = JSONObject & {
  type: string;
  items: JSONObject[];
};

/**
 * Gets rid of unnecessary keys in an object
 * and if the only keys in an object are `$t` or `$t` and `type`
 * it makes the whole object the value of `$t`
 * otherwise it renames `$t` to `text` for consistency.
 */
const cleanObject = (obj: JSONObject) => {
  if (obj.$t !== undefined) {
    let keys = 0;
    for (const _ in obj) {
      if (++keys > 2) break;
    }
    if (keys === 1 || (keys === 2 && obj.type !== undefined)) {
      return obj.$t;
    }
    obj.text = obj.$t;
    delete obj.$t;
  }

  return obj;
};

/**
 * Parses a JSON feed.
 *
 * @param buffer If true, will buffer entire object.
 */
export default class JSONFeedParser implements Parser {
  private _buffer: boolean;
  private _parser: CParser;
  private _decoder = new StringDecoder('utf8');
  private _currObj: JSONAny;
  private _currKey: string | number;

  constructor(buffer: boolean, emitter: EventEmitter) {
    this._buffer = buffer;
    const parser = clarinet.parser();
    this._parser = parser;
    type StackItem = {
      obj: JSONAny;
      key: string | number;
      arr: boolean;
    };
    const stack: StackItem[] = [];
    this._currObj = {};
    this._currKey = 'feed';
    let inArray = false;
    let feedJustFound = false;

    // Look for a `feed` object in case this is a JSON-encoded Atom feed,
    // and place its keys onto the root object.
    const checkFeed = (key: string) => {
      if (key === 'feed') {
        feedJustFound = true;
        parser.onopenobject = onopenobject;
        parser.onkey = onkey;
      }
    };

    const onvalue = (value: JSONValue) => {
      feedJustFound = false;
      (this._currObj as JSONObject)[this._currKey] = value;
      if (stack.length === 1) {
        emitter.emit(this._currKey as string, value);
        if (!buffer) {
          delete (this._currObj as JSONObject)[this._currKey as string];
        }
      }
      if (inArray) {
        (this._currKey as number)++;
      }
    };

    const onopenobject = (key: string) => {
      if (feedJustFound) {
        feedJustFound = false;
        this._currKey = key;
        return;
      }
      const obj = {};
      (this._currObj as JSONObject)[this._currKey] = obj;
      stack.push({
        obj: this._currObj,
        key: this._currKey,
        arr: inArray,
      });
      this._currObj = obj;
      this._currKey = key;
      inArray = false;
    };

    const onkey = (key: string) => {
      this._currKey = key;
    };

    const oncloseobject = () => {
      const parent = stack.pop();
      if (!parent) {
        return;
      }
      this._currObj = parent.obj;
      this._currKey = parent.key;
      inArray = parent.arr;

      // Clean object.
      const currObj = this._currObj as JSONObject;
      currObj[this._currKey] = cleanObject(
        currObj[this._currKey] as JSONObject,
      );

      // Emit key in feed if curr is parent.
      if (stack.length === 1) {
        emitter.emit(`${this._currKey}`, currObj[this._currKey]);
        if (!buffer) {
          delete currObj[this._currKey];
        }

        // Or parent is array.
      } else if (inArray) {
        const currArr = currObj as unknown as JSONArray;
        if (stack.length === 2) {
          const key = stack[1].key;
          const event =
            key === 'entry' || key === 'items'
              ? 'item'
              : (stack[1].key as string);
          const data = currArr[this._currKey as number];
          emitter.emit(event, data);
          if (!buffer) {
            currArr.pop();
          }
        }

        if (stack.length > 2 || buffer) {
          (this._currKey as number)++;
        }
      }
    };

    const onopenarray = () => {
      feedJustFound = false;
      const obj: JSONAny = [];
      (this._currObj as JSONObject)[this._currKey] = obj;
      stack.push({
        obj: this._currObj,
        key: this._currKey,
        arr: inArray,
      });
      this._currObj = obj;
      this._currKey = 0;
      inArray = true;
    };

    const onclosearray = () => {
      const parent = stack.pop() as StackItem;
      this._currObj = parent.obj;
      this._currKey = parent.key;
      inArray = parent.arr;

      if (stack.length === 1) {
        if (!buffer) {
          delete (this._currObj as JSONObject)[this._currKey];
        }
      } else if (inArray) {
        (this._currKey as number)++;
      }
    };

    parser.onopenobject = (key: string) => {
      checkFeed(key);
      onopenobject(key);
    };
    parser.onkey = (key: string) => {
      checkFeed(key);
      onkey(key);
    };
    parser.onvalue = onvalue;
    parser.oncloseobject = oncloseobject;
    parser.onopenarray = onopenarray;
    parser.onclosearray = onclosearray;
    parser.onerror = (err: Error) => {
      emitter.emit('error', err);
    };
  }

  write(chunk: Buffer) {
    this._parser.write(this._decoder.write(chunk));
  }

  end() {
    this._parser.write(this._decoder.end());
    this._parser.close();
  }

  done() {
    if (!this._buffer) {
      return;
    }
    const root = (this._currObj as JSONObject)[this._currKey] as JSONRoot;
    root.type = 'json';
    if (Array.isArray(root.entry)) {
      root.items = root.entry;
    }
    delete root.entry;
    return root as Feed;
  }
}
