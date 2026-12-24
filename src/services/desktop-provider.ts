import { invoke, isDesktop } from './desktop.ts';
import type { Auth, AuthProvider } from 'firebase/auth';

interface Grant {
  requestUri: string;
  sessionId: string;
}

interface Popup {
  id: string;
  type: string;
  auth: Auth;
  user: Auth['currentUser'];
  provider: string;
}

interface Consumer {
  eventId: string;
  onAuthEvent(event: { type: string; urlResponse: string; sessionId: string; postBody: string }): Promise<void>;
  onError(error: Error): void;
}

// The Firebase JS popup strategy supplies an operation (sign-in, link, or
// reauthentication) and consumes the IdP callback. On Mac the system browser
// returns it directly to the app, in place of the web helper's iframe.
class SystemBrowserResolver {
  private popup: Popup | null = null;

  _initialize() {
    return Promise.resolve(this);
  }

  _openPopup(auth: Auth, provider: AuthProvider, type: string, id: string) {
    const popup = { auth, user: auth.currentUser, provider: provider.providerId, type, id };
    this.popup = popup;
    const close = () => {
      if (this.popup === popup) this.popup = null;
    };
    return Promise.resolve({ window: null, close });
  }

  registerConsumer(consumer: Consumer) {
    const popup = this.popup;
    if (!popup || popup.id !== consumer.eventId) return;
    void invoke<Grant>('desktop_provider', { provider: popup.provider })
      .then(grant => {
        if (this.popup !== popup) return;
        if (popup.auth.currentUser !== popup.user) {
          throw new Error('auth/cancelled-popup-request');
        }
        return consumer.onAuthEvent({
          type: popup.type,
          urlResponse: grant.requestUri,
          sessionId: grant.sessionId,
          postBody: new URLSearchParams({ providerId: popup.provider }).toString(),
        });
      })
      .catch((failure: unknown) => {
        if (this.popup !== popup) return;
        const code = typeof failure === 'string' ? failure
          : failure instanceof Error ? failure.message : '';
        const error = code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request'
          ? code : 'auth/internal-error';
        consumer.onError(Object.assign(new Error(error), { code: error }));
      });
  }

  unregisterConsumer(consumer: Consumer) {
    if (this.popup?.id === consumer.eventId) this.popup = null;
  }

  // The command validates the calling window's origin. Its callback uses IPC
  // and does not require third-party iframe storage.
  _originValidation() { return Promise.resolve(); }
  _isIframeWebStorageSupported(_auth: Auth, report: (supported: boolean) => void) { report(true); }
}

export const desktopProviderResolver = isDesktop() ? SystemBrowserResolver : undefined;
