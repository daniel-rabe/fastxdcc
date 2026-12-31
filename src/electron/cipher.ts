/**
 * Password encryption by the operating system: DPAPI on Windows, the keychain on macOS,
 * a secret service on Linux.
 *
 * Only the asynchronous half of `safeStorage` is used, because the synchronous one is
 * gone from Electron 46.
 */

import { safeStorage } from 'electron';
import type { Cipher } from '../app/logins.js';

export const systemCipher: Cipher = {
  async available() {
    // Without a secret store Linux "encrypts" with a password that is built in, which
    // anyone can undo. That counts as no encryption.
    if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') {
      return false;
    }
    return safeStorage.isAsyncEncryptionAvailable();
  },
  async encrypt(text) {
    return (await safeStorage.encryptStringAsync(text)).toString('base64');
  },
  async decrypt(data) {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(
      Buffer.from(data, 'base64'),
    );
    return { text: result, stale: shouldReEncrypt };
  },
};
