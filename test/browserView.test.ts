import type { BrowserWindow } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const close = vi.fn();
let contentsDestroyed = false;

vi.mock('electron', () => ({
  WebContentsView: class {
    webContents = {
      session: {
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
        on: () => {},
      },
      debugger: { attach: () => {}, sendCommand: async () => {} },
      on: () => {},
      setWindowOpenHandler: () => {},
      loadURL: async () => {},
      isDestroyed: () => contentsDestroyed,
      close,
    };
    setBounds(): void {}
    setVisible(): void {}
  },
}));

const { EmbeddedBrowser } = await import('../src/electron/browserView.js');

/** Like the real thing, `contentView` throws once the window has been destroyed. */
function fakeWindow() {
  const removeChildView = vi.fn();
  const state = { destroyed: false };
  const window = {
    isDestroyed: () => state.destroyed,
    get contentView() {
      if (state.destroyed) throw new TypeError('Object has been destroyed');
      return { addChildView: () => {}, removeChildView };
    },
  };
  return { window: window as unknown as BrowserWindow, state, removeChildView };
}

function openPage(window: BrowserWindow) {
  const browser = new EmbeddedBrowser(window, {
    onState: () => {},
    onIrcLink: () => {},
    onNotice: () => {},
  });
  browser.navigate('https://example.com/');
  return browser;
}

describe('EmbeddedBrowser.destroy', () => {
  beforeEach(() => {
    close.mockClear();
    contentsDestroyed = false;
  });

  it('closes the page after the window has already been destroyed', () => {
    const { window, state } = fakeWindow();
    const browser = openPage(window);
    state.destroyed = true;

    expect(() => browser.destroy()).not.toThrow();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('detaches the view while the window is still open, and only once', () => {
    const { window, removeChildView } = fakeWindow();
    const browser = openPage(window);

    browser.destroy();
    browser.destroy();
    expect(removeChildView).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('leaves a page alone that went away with the window', () => {
    const { window, state } = fakeWindow();
    const browser = openPage(window);
    state.destroyed = true;
    contentsDestroyed = true;

    expect(() => browser.destroy()).not.toThrow();
    expect(close).not.toHaveBeenCalled();
  });
});
