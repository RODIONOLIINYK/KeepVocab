export function safeImageSourceUrl(value) {
  const text = String(value || '').trim();
  if (!/^https:\/\//i.test(text)) return '';
  try { const u = new URL(text); return u.protocol === 'https:' && !u.username && !u.password ? u.href : ''; } catch { return ''; }
}

export function safeImageUrl(value) {
  const text = String(value || '').trim(), remote = safeImageSourceUrl(text);
  if (remote) return remote;
  const m = text.match(/^data:image\/(jpeg|png|webp|gif);base64,([a-z0-9+/=\s]+)$/i);
  const data = m?.[2].replace(/\s/g, '');
  return data && data.length % 4 === 0 && /^[a-z0-9+/]+={0,2}$/i.test(data) ? `data:image/${m[1].toLowerCase()};base64,${data}` : '';
}

export function savedWordImage(word) {
  const url = safeImageUrl(word?.imageUrl);
  return url ? { url, thumbnailUrl: url, sourceUrl: safeImageSourceUrl(word.imageSourceUrl) || safeImageSourceUrl(url), title: word.word || 'Saved visual cue', attribution: word.imageAttribution || '', license: word.imageLicense || '', searchQuery: word.imageSearchQuery || '' } : null;
}
