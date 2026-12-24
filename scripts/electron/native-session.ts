import type { DesktopReply } from '../../src/types/desktop.d.ts';
import type { overleaf } from './overleaf.ts';

export interface NativeModule {
  invoke(command: string, args: Record<string, unknown>, stream?: string, login?: unknown): Promise<DesktopReply>;
  reset(): Promise<void>;
}

export function nativeSession(load: () => NativeModule, login: ReturnType<typeof overleaf>) {
  let native: NativeModule | undefined;
  let generation = 0;
  let pending = Promise.resolve();
  let activation = pending;
  let released: Promise<void> | undefined;

  function invoke(command: string, args: Record<string, unknown>, stream?: string) {
    const page = generation;
    const previousPage = released;
    const uid = args.uid;
    const ordered = command === 'editor_set_account' || command === 'agent_start_turn'
      || command === 'editor_overleaf_login' || command === 'editor_overleaf_cancel_login';
    const expired = { error: 'The PaperTok window has closed.' };

    async function run(): Promise<DesktopReply> {
      if (previousPage) await previousPage;
      if (page !== generation) return expired;
      if (command === 'editor_set_account' && uid === null && !native) return { value: null };
      native ??= load();
      const opening = login.active();
      const cookies = command === 'editor_overleaf_account' || command === 'editor_overleaf_status'
        ? await login.candidate(uid) : undefined;
      if (page !== generation) return expired;
      const reply = await native.invoke(command, args, stream, cookies);
      if (page !== generation) {
        // A turn or an account activation can finish after reset. The next page's
        // activations stay queued until the old one has released its resources.
        if (ordered) await native.reset();
        return expired;
      }
      if ('error' in reply) return reply;
      if (command === 'editor_set_account' && login.active()?.uid !== uid) login.close();
      if (command === 'editor_overleaf_login' && typeof uid === 'string' && typeof reply.value === 'number') {
        try {
          login.open(uid, reply.value);
        } catch (error) {
          await native.invoke('editor_overleaf_cancel_login', { uid });
          throw error;
        }
        return { value: null };
      }
      if (opening && opening.uid === uid && (command === 'editor_overleaf_cancel_login'
        || command === 'editor_overleaf_logout' || command === 'agent_account_delete')) login.close(opening.attempt);
      return reply;
    }

    if (!ordered) {
      if (!command.startsWith('agent_') || uid === undefined || command === 'agent_account_delete') return run();
      // Project files follow activation without holding up sign-out for a file picker.
      // Even the same UID signing back in gets a new activation.
      const current = activation;
      const changed = { error: 'The PaperTok account changed.' };
      return current.then(async () => {
        if (current !== activation) return changed;
        const reply = await run();
        return current === activation ? reply : changed;
      });
    }
    const result = pending.then(run);
    pending = result.then(() => undefined, () => undefined);
    if (command === 'editor_set_account') activation = pending;
    return result;
  }

  return {
    invoke,
    reset() {
      generation++;
      login.close();
      if (!native) return;
      // Stop agents now. Releasing the account can wait for a file copy.
      // Keep that work off Electron's main thread and ahead of the next page.
      released = Promise.all([released, pending, native.reset()]).then(() => undefined);
      void released.catch(console.error);
    },
  };
}
