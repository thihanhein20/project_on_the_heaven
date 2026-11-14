/**
 * A small parser for mongosh-style commands such as
 *   db.users.find({ age: { $gt: 18 } }).sort({ name: 1 }).limit(10)
 * Arguments are parsed as data (JSON5 + Extended JSON), never executed as code.
 */
import JSON5 from "json5";
import { BSON } from "mongodb";

export interface Call {
  method: string;
  args: unknown[];
}

export type MongoOp =
  | { kind: "showCollections" }
  | { kind: "db"; method: "runCommand" | "createCollection" | "getCollectionNames"; args: unknown[] }
  | { kind: "collection"; collection: string; call: Call; chain: Call[] };

export class ParseError extends Error {
  statusCode = 400;
}

const IDENT = /^[A-Za-z_$][\w$]*/;

/** From an opening "(" return the text inside the matching ")" and the index after it. */
function readParens(s: string, start: number): [string, number] {
  if (s[start] !== "(") throw new ParseError(`Expected "(" at position ${start + 1}`);
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) {
        if (c !== ")") throw new ParseError("Unbalanced brackets");
        return [s.slice(start + 1, i), i + 1];
      }
    }
  }
  throw new ParseError("Missing closing )");
}

/** Turn mongosh helpers into Extended JSON, then parse the argument list as data. */
export function parseArgs(text: string): unknown[] {
  if (!text.trim()) return [];
  const ejsonText = text
    .replace(/ObjectId\(\s*(['"])([0-9a-fA-F]{24})\1\s*\)/g, '{"$oid":"$2"}')
    .replace(/(?:ISODate|new\s+Date)\(\s*(['"])([^'"]*)\1\s*\)/g, '{"$date":"$2"}');
  let parsed: unknown;
  try {
    parsed = JSON5.parse(`[${ejsonText}]`);
  } catch (err) {
    throw new ParseError(`Could not read the arguments: ${(err as Error).message.replace(/^JSON5: /, "")}`);
  }
  return BSON.EJSON.deserialize({ a: parsed } as BSON.Document, { relaxed: true }).a as unknown[];
}

function readCall(s: string, i: number): [Call, number] {
  const m = IDENT.exec(s.slice(i));
  if (!m) throw new ParseError(`Expected a method name at position ${i + 1}`);
  const [argText, next] = readParens(s, i + m[0].length);
  return [{ method: m[0], args: parseArgs(argText) }, next];
}

export function parseMongo(input: string): MongoOp {
  const s = input.trim().replace(/;\s*$/, "").trim();
  if (/^show\s+(collections|tables)$/i.test(s)) return { kind: "showCollections" };
  if (!s.startsWith("db.")) {
    throw new ParseError('Commands start with "db." e.g. db.users.find({}) or "show collections"');
  }

  let i = 3;
  let collection: string;
  const head = IDENT.exec(s.slice(i));
  if (!head) throw new ParseError("Expected a collection name after db.");

  if (head[0] === "getCollection") {
    const [arg, next] = readParens(s, i + head[0].length);
    const [name] = parseArgs(arg);
    if (typeof name !== "string") throw new ParseError("getCollection needs a name in quotes");
    collection = name;
    i = next;
  } else if (["runCommand", "createCollection", "getCollectionNames"].includes(head[0]) && s[i + head[0].length] === "(") {
    const [call, next] = readCall(s, i);
    if (next !== s.length) throw new ParseError(`Unexpected text after ${call.method}(...)`);
    return { kind: "db", method: call.method as "runCommand", args: call.args };
  } else {
    collection = head[0];
    i += head[0].length;
  }

  if (s[i] !== ".") throw new ParseError(`Expected .method(...) after db.${collection}`);
  const [call, afterCall] = readCall(s, i + 1);
  i = afterCall;
  const chain: Call[] = [];
  while (i < s.length) {
    if (s[i] !== ".") throw new ParseError(`Unexpected text at position ${i + 1}: "${s.slice(i, i + 15)}"`);
    const [c, next] = readCall(s, i + 1);
    chain.push(c);
    i = next;
  }
  return { kind: "collection", collection, call, chain };
}
