/** The bytes of a base64 payload from the Mac app's editor commands, as a Blob of `type`. */
export function base64Blob(data: string, type: string): Blob {
  if ('fromBase64' in Uint8Array && typeof Uint8Array.fromBase64 === 'function') {
    return new Blob([Uint8Array.fromBase64(data)], { type });
  }
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type });
}
