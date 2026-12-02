import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { createApplication } from '../functions/app.mjs';
import { MemoryStore } from '../functions/store.mjs';
import { createQwenAdapter } from '../functions/model.mjs';

// Local-only, publicly documented test key. Production has no fallback and must
// provide APP_ENCRYPTION_KEY through Qoder Secrets.
const DEV_ENCRYPTION_KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';

export function createBackendServer({
  store = new MemoryStore(), env = process.env, modelAdapter,
  clock = { now: () => Date.now() },
} = {}) {
  const application = createApplication({
    store,
    encryptionKey: env.APP_ENCRYPTION_KEY || DEV_ENCRYPTION_KEY,
    modelAdapter: modelAdapter || createQwenAdapter({ env }),
    env,
    clock,
    production: false,
  });
  const server = http.createServer(async (incoming, outgoing) => {
    let body = null;
    try {
      if (!['GET', 'HEAD'].includes(incoming.method)) {
        const chunks = [];
        let size = 0;
        for await (const chunk of incoming) {
          size += chunk.length;
          if (size > 65536) {
            outgoing.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            outgoing.end(JSON.stringify({ error: 'payload_too_large' }));
            return;
          }
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      }
      const headers = new Headers();
      for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
        const name = incoming.rawHeaders[index];
        const value = incoming.rawHeaders[index + 1];
        if (!['host', 'connection', 'content-length'].includes(name.toLowerCase())) headers.append(name, value);
      }
      // This identity bridge exists only in this dev server. The portable app
      // never reads identity headers; production uses createSiteContext.user.
      const developmentUserId = incoming.headers['x-dev-user-id'];
      const user = typeof developmentUserId === 'string' && developmentUserId.length <= 128
        ? { id: developmentUserId } : null;
      const request = new Request(`http://127.0.0.1${incoming.url}`, {
        method: incoming.method, headers,
        ...(body && !['GET', 'HEAD'].includes(incoming.method) ? { body } : {}),
      });
      const result = await application({ request, user });
      const responseHeaders = {};
      for (const [name, value] of result.headers) {
        if (name.toLowerCase() !== 'set-cookie') responseHeaders[name] = value;
      }
      const cookies = typeof result.headers.getSetCookie === 'function'
        ? result.headers.getSetCookie() : [result.headers.get('set-cookie')].filter(Boolean);
      if (cookies.length) responseHeaders['set-cookie'] = cookies;
      outgoing.writeHead(result.status, responseHeaders);
      outgoing.end(Buffer.from(await result.arrayBuffer()));
    } catch {
      if (!outgoing.headersSent) {
        outgoing.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      }
      // Never print request bodies, cookies, credentials or model output.
      outgoing.end(JSON.stringify({ error: 'internal_error' }));
    }
  });
  return { server, application };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const port = Number.parseInt(process.env.PORT || '8001', 10);
  const { server } = createBackendServer();
  server.listen(port, '127.0.0.1', () => {
    process.stdout.write(`对页本地后端：http://127.0.0.1:${port}/functions/v1/app/api/health\n`);
  });
}
