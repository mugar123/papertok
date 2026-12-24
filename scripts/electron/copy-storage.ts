export function copyStorage(rows: [string, string][], storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) {
  const added: string[] = [];
  try {
    for (const [key, value] of rows) {
      if (storage.getItem(key) !== null) continue;
      storage.setItem(key, value);
      added.push(key);
    }
  } catch (error) {
    for (const key of added) storage.removeItem(key);
    throw error;
  }
}
