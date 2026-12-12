#!/usr/bin/env node
/**
 * A stand-in for Sentry or GlitchTip (ADR 0025): takes envelopes on `/api/<project>/envelope/` and
 * prints each event as the hub sent it, so crash reports can be tried without an account anywhere.
 *
 *   node apps/hub/scripts/stand-in-ingest.mjs            # listens on 127.0.0.1:9000
 *   RENAISSANCE_SENTRY_DSN=http://standin@127.0.0.1:9000/1 pnpm --filter hub dev
 */
import { createServer } from 'node:http';

const port = Number(process.env.PORT ?? 9000);

createServer((req, res) => {
  const match = /^\/api\/(\d+)\/envelope\/?$/.exec(req.url ?? '');
  if (req.method !== 'POST' || !match) {
    res.writeHead(404).end();
    return;
  }
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const [header, item, payload] = body.split('\n');
    try {
      const event = JSON.parse(payload ?? '{}');
      console.log(
        JSON.stringify(
          {
            project: match[1],
            auth: (req.headers['x-sentry-auth'] ?? '').replace(/sentry_key=[^,]+/, 'sentry_key=…'),
            envelope: JSON.parse(header ?? '{}'),
            item: JSON.parse(item ?? '{}'),
            event,
          },
          null,
          2,
        ),
      );
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ id: event.event_id }));
    } catch {
      res.writeHead(400).end();
    }
  });
}).listen(port, '127.0.0.1', () => console.log(`stand-in ingest on http://127.0.0.1:${port}`));
