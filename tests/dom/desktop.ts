type Handler = (message: unknown) => void;

export function mockDesktop(
  invoke: (command: string, args: Record<string, unknown>) => unknown,
  onListen?: () => Promise<void>,
) {
  const events = new Map<string, Set<Handler>>();
  const bridge = {
    async invoke(command: string, args: Record<string, unknown>) {
      try {
        return { value: await invoke(command, args) };
      } catch (error) {
        return { error };
      }
    },
    async listen(event: string, callback: Handler) {
      const listeners = events.get(event) ?? new Set<Handler>();
      events.set(event, listeners);
      listeners.add(callback);
      try {
        if (onListen) await onListen();
      } catch (error) {
        listeners.delete(callback);
        throw error;
      }
      return () => listeners.delete(callback);
    },
  };
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: bridge });
  return {
    listening: (event: string) => Boolean(events.get(event)?.size),
    emit(event: string, payload: unknown) {
      const listeners = [...events.get(event) ?? []];
      for (const listener of listeners) listener(payload);
      return listeners.length;
    },
  };
}
