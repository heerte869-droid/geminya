export const MAX_FRAME = 4 * 1024 * 1024;
export const MAX_HOST_TO_EXT_FRAME = 900 * 1024;

export function lines(onMessage, onError, maxBytes = MAX_FRAME) {
  let buffer = Buffer.alloc(0);
  let broken = false;
  return (bytes) => {
    if (broken) return;
    buffer = Buffer.concat([buffer, bytes]);
    try {
      for (let end; (end = buffer.indexOf(10)) >= 0; ) {
        if (end > maxBytes) throw new Error('frame too large');
        const raw = buffer.subarray(0, end).toString('utf8');
        buffer = buffer.subarray(end + 1);
        if (!raw) continue;
        onMessage(JSON.parse(raw));
      }
      if (buffer.length > maxBytes) throw new Error('frame too large');
    } catch (error) {
      broken = true;
      onError(error);
    }
  };
}

export function writeLine(stream, value, maxBytes = MAX_FRAME) {
  const bytes = JSON.stringify(value);
  if (Buffer.byteLength(bytes) > maxBytes) throw new Error('frame too large');
  stream.write(bytes + '\n');
}
