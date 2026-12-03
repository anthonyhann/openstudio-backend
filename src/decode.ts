export function decodePayload(value: string, maxBytes = 50 * 1024 * 1024) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw Object.assign(new Error('invalid base64 payload'), { statusCode: 400 });
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length) throw Object.assign(new Error('empty payload'), { statusCode: 400 });
  if (bytes.length > maxBytes) throw Object.assign(new Error('payload too large'), { statusCode: 413 });
  return new Uint8Array(bytes);
}
