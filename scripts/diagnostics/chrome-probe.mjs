import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

export function launchChrome(port, profile) {
  // Set CHROME to the path of another Chromium binary on machines without Chrome.
  const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  mkdirSync(profile, { recursive: true });
  return spawn(chrome, [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', '--hide-scrollbars', 'about:blank',
  ], { stdio: 'ignore' });
}

export async function emulateMobile(cdp, maxTouchPoints) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints });
}

async function pageTarget(port) {
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = targets.find(target => target.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* Chrome may still be starting. */ }
    await sleep(100);
  }
  throw new Error('no page target');
}

export async function connectPage(port) {
  const socket = new WebSocket(await pageTarget(port));
  await once(socket, 'open');
  const pending = new Map();
  const listeners = new Map();
  let nextId = 0;

  socket.addEventListener('message', event => {
    const { id, method, params, error, result } = JSON.parse(event.data);
    if (!id) {
      for (const listener of listeners.get(method) || []) listener(params);
      return;
    }
    const request = pending.get(id);
    pending.delete(id);
    if (error) request.reject(new Error(JSON.stringify(error)));
    else request.resolve(result);
  });

  function send(method, params = {}) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  return {
    send,
    on(method, listener) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(listener);
    },
    async eval(expression) {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw new Error(exceptionDetails.text + ' ' + (exceptionDetails.exception?.description || ''));
      return result.value;
    },
  };
}
