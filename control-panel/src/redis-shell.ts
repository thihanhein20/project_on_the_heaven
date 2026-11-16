/**
 * Splits redis-cli style input into commands: one command per line, words separated by spaces,
 * "double quotes" with escapes (\n \t \" \\ \xHH) and 'single quotes' kept literally.
 * Lines that are empty or start with # are ignored.
 */
export class RedisParseError extends Error {
  statusCode = 400;
}

export function parseRedisLine(line: string, lineNo = 1): string[] {
  const args: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length) break;
    let word = "";
    while (i < line.length && !/\s/.test(line[i])) {
      const ch = line[i];
      if (ch === '"') {
        i++;
        let closed = false;
        while (i < line.length) {
          const c = line[i];
          if (c === "\\" && i + 1 < line.length) {
            const n = line[i + 1];
            if (n === "x" && /^[0-9a-fA-F]{2}$/.test(line.slice(i + 2, i + 4))) {
              word += String.fromCharCode(parseInt(line.slice(i + 2, i + 4), 16));
              i += 4;
              continue;
            }
            word += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
            i += 2;
            continue;
          }
          if (c === '"') { closed = true; i++; break; }
          word += c;
          i++;
        }
        if (!closed) throw new RedisParseError(`Line ${lineNo}: missing closing "`);
      } else if (ch === "'") {
        i++;
        let closed = false;
        while (i < line.length) {
          const c = line[i];
          if (c === "\\" && line[i + 1] === "'") { word += "'"; i += 2; continue; }
          if (c === "'") { closed = true; i++; break; }
          word += c;
          i++;
        }
        if (!closed) throw new RedisParseError(`Line ${lineNo}: missing closing '`);
      } else {
        word += ch;
        i++;
      }
    }
    args.push(word);
  }
  return args;
}

export function parseRedisScript(text: string): { line: number; args: string[] }[] {
  const commands: { line: number; args: string[] }[] = [];
  text.split(/\r?\n/).forEach((raw, idx) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const args = parseRedisLine(trimmed, idx + 1);
    if (args.length) commands.push({ line: idx + 1, args });
  });
  if (!commands.length) throw new RedisParseError("Type a Redis command, e.g. SET mykey hello");
  if (commands.length > 100) throw new RedisParseError("At most 100 commands per run");
  return commands;
}
