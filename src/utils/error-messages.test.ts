import test from 'node:test';
import assert from 'node:assert/strict';
import { getUiErrorMessage } from './error-messages.ts';

test('localizes stable error codes', () => {
  assert.equal(
    getUiErrorMessage('ENTITY_LOAD_FAILED'),
    'This entity could not be loaded. Check your connection and try again.',
  );
});

test('never exposes an unknown Spanish message in the English interface', () => {
  assert.equal(
    getUiErrorMessage('No se pudo conectar con el proveedor.', 'FEED_LOAD_FAILED'),
    'Papers could not be loaded. Check your connection and try again.',
  );
});

test('a failed sign-in check before deletion says why instead of the generic deletion failure', () => {
  const generic = getUiErrorMessage('ACCOUNT_DELETION_FAILED');
  for (const code of ['auth/user-mismatch']) {
    const message = getUiErrorMessage({ code, message: 'raw provider copy' }, 'ACCOUNT_DELETION_FAILED');
    assert.notEqual(message, generic, code);
    assert.notEqual(message, 'raw provider copy', code);
  }
});

test('supports provider error objects without exposing their raw message', () => {
  assert.equal(
    getUiErrorMessage({ code: 'auth/popup-blocked', message: 'raw provider copy' }, 'AUTH_FAILED'),
    'The browser blocked the sign-in window.',
  );
});

test('an ORCID change refused by the daily or hourly limit says to try again later', () => {
  assert.equal(
    getUiErrorMessage({ code: 'ORCID_WRITE_LIMIT' }, 'ORCID_FAILED'),
    'PaperTok has reached a limit for ORCID account changes. Try again later.',
  );
});
