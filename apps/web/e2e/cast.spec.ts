import { expect, test } from '@playwright/test';

/**
 * The built page's Content-Security-Policy lets Google's Cast sender load (F51): the sender script,
 * the framework it adds, and Chrome's versioned sender under `eureka/clank`, and nothing else from
 * gstatic or anywhere. Google is never called: every gstatic request is answered here with a stand-in
 * that behaves like the real sender, but the policy that allows or blocks each one is the page's own,
 * enforced by the browser before any request is made.
 *
 * The real sender adds its other scripts by protocol-relative address (`//www.gstatic.com/...`), so
 * on a plain-http page they are requested over http; the stand-in does the same, and the page is
 * opened both as `http://localhost` (the address a local install is tried at) and as `127.0.0.1`.
 */
const SENDER = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
const FRAMEWORK = '//www.gstatic.com/cast/sdk/libs/sender/1.0/cast_framework.js';
const CLANK = '//www.gstatic.com/eureka/clank/';

/**
 * Google's `cast_sender.js` as it reads (December 2026), in short: it adds the framework, and tries
 * Chrome's versioned sender for this Chrome, the one before, then the unversioned one, stopping at
 * the first that loads; casting is available once the framework and a sender have loaded.
 */
const STUB_SENDER = `
  (function () {
    var report = window.__onGCastApiAvailable;
    var left = 2;
    function done() { if (--left === 0 && report) report(true); }
    function fail() { if (report) report(false); }
    function add(src, onload, onerror) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = onload;
      s.onerror = onerror;
      (document.head || document.documentElement).appendChild(s);
    }
    add('${FRAMEWORK}', done, fail);
    var version = parseInt((navigator.userAgent.match(/Chrome\\/([0-9]+)/) || [])[1], 10);
    var senders = ['${CLANK}' + version + '/cast_sender.js', '${CLANK}' + (version - 1) + '/cast_sender.js', '${CLANK}cast_sender.js'];
    (function next() { senders.length ? add(senders.shift(), done, next) : fail(); })();
  })();
`;

for (const origin of ['http://localhost:4173', 'http://127.0.0.1:4173']) {
  test.describe(`on ${origin}`, () => {
    test.use({ baseURL: origin });

    test('the page’s policy lets the Cast sender and the scripts it adds load, and no other outside script', async ({
      page,
    }) => {
      const requested: string[] = [];
      await page.route(/^https?:\/\/www\.gstatic\.com\//, (route) => {
        const url = route.request().url();
        requested.push(url);
        route.fulfill({
          contentType: 'text/javascript',
          body: url.startsWith('https://www.gstatic.com/cv/js/sender/')
            ? STUB_SENDER
            : '/* stub */',
        });
      });
      await page.route(/^https?:\/\/evil\.example\//, (route) => {
        requested.push(route.request().url());
        route.fulfill({ contentType: 'text/javascript', body: '/* stub */' });
      });
      const violations: string[] = [];
      page.on('console', (message) => {
        if (/Content Security Policy/i.test(message.text())) violations.push(message.text());
      });
      await page.goto('/?lang=en');
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      expect(new URL(page.url()).origin).toBe(origin);

      // The sender loads the way the app adds it (sdk.ts), and reports casting available.
      const available = await page.evaluate(
        (src) =>
          new Promise<boolean | string>((resolve) => {
            (window as { __onGCastApiAvailable?: (ok: boolean) => void }).__onGCastApiAvailable = (
              ok,
            ) => resolve(ok);
            const script = document.createElement('script');
            script.src = src;
            script.async = true;
            script.onerror = () => resolve('blocked');
            document.head.append(script);
            setTimeout(() => resolve('timeout'), 10_000);
          }),
        SENDER,
      );
      expect(violations).toEqual([]);
      expect(available).toBe(true);
      // On this http page the sender's own additions come over http, as the real sender's do.
      const version = /Chrome\/(\d+)/.exec(await page.evaluate(() => navigator.userAgent))?.[1];
      expect(requested).toEqual(
        expect.arrayContaining([
          SENDER,
          `http:${FRAMEWORK}`,
          `http:${CLANK}${version}/cast_sender.js`,
        ]),
      );

      // Anything else, even elsewhere on gstatic, is refused by the policy and never requested.
      const blocked = await page.evaluate(
        async (urls) => {
          const seen: string[] = [];
          document.addEventListener('securitypolicyviolation', (event) =>
            seen.push(event.blockedURI),
          );
          const results = await Promise.all(
            urls.map(
              (src) =>
                new Promise<string>((resolve) => {
                  const script = document.createElement('script');
                  script.src = src;
                  script.onload = () => resolve('loaded');
                  script.onerror = () => resolve('blocked');
                  document.head.append(script);
                }),
            ),
          );
          return { results, seen };
        },
        [
          'https://www.gstatic.com/recaptcha/other.js',
          '//www.gstatic.com/recaptcha/other.js',
          '//www.gstatic.com/cast/sdk/libs/sender/1.0/other.js',
          'https://gstatic.com/eureka/clank/140/cast_sender.js',
          '//www.gstatic.com:8080/eureka/clank/x.js',
          'https://evil.example/x.js',
          '//evil.example/www.gstatic.com/eureka/clank/x.js',
        ],
      );
      expect(blocked.results).toEqual(Array(7).fill('blocked'));
      expect(blocked.seen).toEqual(
        expect.arrayContaining([
          'https://www.gstatic.com/recaptcha/other.js',
          'http://www.gstatic.com/recaptcha/other.js',
          'http://www.gstatic.com/cast/sdk/libs/sender/1.0/other.js',
          'https://gstatic.com/eureka/clank/140/cast_sender.js',
          'http://www.gstatic.com:8080/eureka/clank/x.js',
          'https://evil.example/x.js',
          'http://evil.example/www.gstatic.com/eureka/clank/x.js',
        ]),
      );
      expect(requested.filter((url) => /recaptcha|evil|other\.js|\/\/gstatic/.test(url))).toEqual(
        [],
      );
    });
  });
}
