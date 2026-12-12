const asBytes = v => v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v || []);

export function bytesToBase64(value) {
  const bytes = asBytes(value);
  if (typeof globalThis.btoa === 'function') {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return globalThis.btoa(bin);
  }
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  throw new Error('Base64 encoding is unavailable.');
}

export function base64ToBytes(value) {
  const s = String(value || '');
  if (typeof globalThis.atob === 'function') return Uint8Array.from(globalThis.atob(s), c => c.charCodeAt(0));
  if (typeof Buffer !== 'undefined') return Uint8Array.from(Buffer.from(s, 'base64'));
  throw new Error('Base64 decoding is unavailable.');
}

export const blobToBase64 = async blob => bytesToBase64(await blob.arrayBuffer());
