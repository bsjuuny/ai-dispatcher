/**
 * Splits a patch into parts of at most `maxBytes` UTF-8 bytes without dropping
 * any content, so a large change can be reviewed in several calls instead of being
 * cut off. Parts break between lines (inside a line only when one line is larger
 * than a part), and a part that starts in the middle of a file repeats that file's
 * header.
 */
export function splitPatch(patch: string, maxBytes: number): string[] {
  if (Buffer.byteLength(patch) <= maxBytes) return [patch];

  const parts: string[] = [];
  let current = '';
  let size = 0;
  let header = '';

  for (const line of patch.split(/(?<=\n)/)) {
    const isHeader = line.startsWith('diff --git ');
    if (isHeader) header = '';
    const prefix = header && Buffer.byteLength(header) < maxBytes / 4 ? `[continued] ${header}` : '';
    const prefixBytes = Buffer.byteLength(prefix);
    for (const piece of splitLine(line, maxBytes - prefixBytes)) {
      const bytes = Buffer.byteLength(piece);
      if (current && size + bytes > maxBytes) {
        parts.push(current);
        current = prefix;
        size = prefixBytes;
      }
      current += piece;
      size += bytes;
    }
    if (isHeader) header = line;
  }
  if (current) parts.push(current);
  return parts;
}

/** Files whose content a text reviewer cannot see: git prints no lines for them. */
export function binaryFilesIn(patch: string): string[] {
  const files: string[] = [];
  for (const match of patch.matchAll(/^Binary files (.+?) and (.+?) differ\r?$/gm)) {
    const path = match[2] === '/dev/null' ? match[1]! : match[2]!;
    files.push(path.replace(/^[ab]\//, ''));
  }
  return [...new Set(files)];
}

function splitLine(line: string, maxBytes: number): string[] {
  if (Buffer.byteLength(line) <= maxBytes) return [line];
  const pieces: string[] = [];
  let piece = '';
  let size = 0;
  for (const character of line) {
    const bytes = Buffer.byteLength(character);
    if (size + bytes > maxBytes) {
      pieces.push(piece);
      piece = '';
      size = 0;
    }
    piece += character;
    size += bytes;
  }
  if (piece) pieces.push(piece);
  return pieces;
}
