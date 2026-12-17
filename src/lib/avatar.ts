const avatars = new Map<string, Promise<string>>();

export function avatarUrl(email: string): Promise<string> {
  const key = email.trim().toLowerCase();
  if (!key || !globalThis.crypto?.subtle) return Promise.resolve('');
  const cached = avatars.get(key);
  if (cached) return cached;
  const url = crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)).then(buffer => {
    const hash = [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return 'https://www.gravatar.com/avatar/' + hash + '?s=32&d=identicon';
  }).catch(() => '');
  if (avatars.size >= 1000) avatars.delete(avatars.keys().next().value!);
  avatars.set(key, url);
  return url;
}
