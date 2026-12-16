import fs from 'node:fs/promises';

export function createRpgHttpHandler({ rpgWeb, rpgPagePath, readPage = (file) => fs.readFile(file, 'utf8') }) {
  if (!rpgWeb || typeof rpgWeb.publicState !== 'function' || typeof rpgWeb.performAction !== 'function') {
    throw new TypeError('rpgWeb inválido.');
  }

  return async function handleRpgHttp(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const json = (code, data) => {
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer'
      });
      res.end(JSON.stringify(data));
    };

    const page = url.pathname.match(/^\\/rpg\\/([A-Za-z0-9_.-]{20,2048})\\/?$/);
    if (req.method === 'GET' && page) {
      const html = await readPage(rpgPagePath);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer'
      });
      res.end(html);
      return true;
    }

    const api = url.pathname.match(/^\\/api\\/rpg\\/([A-Za-z0-9_.-]{20,2048})\\/?$/);
    if (req.method === 'GET' && api) {
      const state = rpgWeb.publicState(api[1]);
      json(state ? 200 : 401, state || { error: 'Link inválido ou expirado.' });
      return true;
    }

    const actionRoute = url.pathname.match(/^\\/api\\/rpg\\/([A-Za-z0-9_.-]{20,2048})\\/action\\/?$/);
    if (req.method !== 'POST' || !actionRoute) return false;

    const origin = req.headers.origin;
    const host = req.headers.host;
    if (origin && origin !== 'https://' + host && origin !== 'http://' + host) {
      json(403, { error: 'Origem não autorizada.' });
      return true;
    }
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) {
      json(403, { error: 'Origem não autorizada.' });
      return true;
    }

    let raw = '';
    let bytes = 0;
    for await (const chunk of req) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 2048) {
        json(413, { error: 'Requisição muito grande.' });
        return true;
      }
      raw += chunk;
    }

    let body;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      json(400, { error: 'JSON inválido.' });
      return true;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      json(400, { error: 'Dados inválidos.' });
      return true;
    }

    const action = typeof body.action === 'string' ? body.action : '';
    const key = typeof body.key === 'string'
      ? (action === 'create_clan' ? body.key.trim().slice(0, 40) : body.key.toLowerCase().slice(0, 40))
      : '';
    const result = rpgWeb.performAction(actionRoute[1], action, key, body.quantity);
    if (!result.success) {
      json(400, result);
      return true;
    }

    const state = rpgWeb.publicState(actionRoute[1]);
    json(200, { ...result, state });
    return true;
  };
}
