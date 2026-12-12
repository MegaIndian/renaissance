import { expect, test } from '@playwright/test';

/**
 * The built page's Content-Security-Policy lets Google's Cast sender load (F51): the sender script,
 * the framework it adds, and Chrome's versioned sender under `eureka/clank`, and nothing else from
 * gstatic or anywhere. Google is never called: every gstatic request is answered here with a stand-in
 * that behaves like the real sender (it adds the other two scripts), but the policy that allows or
 * blocks each one is the page's own, enforced by the browser before any request is made.
 */
const SENDER = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
const FRAMEWORK = 'https://www.gstatic.com/cast/sdk/libs/sender/1.0/cast_framework.js';
const CLANK = 'https://www.gstatic.com/eureka/clank/140/cast_sender.js';

const STUB_SENDER = `
  (function () {
    var left = 2;
    function done() { if (--left === 0) window.__onGCastApiAvailable && window.__onGCastApiAvailable(true); }
    ['${CLANK}', '${FRAMEWORK}'].forEach(function (src) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = done;
      s.onerror = function () { window.__onGCastApiAvailable && window.__onGCastApiAvailable(false); };
      document.head.appendChild(s);
    });
  })();
`;

test('the page’s policy lets the Cast sender and the two scripts it adds load, and no other outside script', async ({
  page,
}) => {
  const requested: string[] = [];
  await page.route('https://www.gstatic.com/**', (route) => {
    const url = route.request().url();
    requested.push(url);
    route.fulfill({
      contentType: 'text/javascript',
      body: url.startsWith('https://www.gstatic.com/cv/js/sender/') ? STUB_SENDER : '/* stub */',
    });
  });
  await page.route('https://evil.example/**', (route) => {
    requested.push(route.request().url());
    route.fulfill({ contentType: 'text/javascript', body: '/* stub */' });
  });
  const violations: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) violations.push(message.text());
  });
  await page.goto('/?lang=en');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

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
  expect(available).toBe(true);
  expect(requested).toEqual(expect.arrayContaining([SENDER, CLANK, FRAMEWORK]));
  expect(violations).toEqual([]);

  // Anything else, even elsewhere on gstatic, is refused by the policy and never requested.
  const blocked = await page.evaluate(
    async (urls) => {
      const seen: string[] = [];
      document.addEventListener('securitypolicyviolation', (event) => seen.push(event.blockedURI));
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
    ['https://www.gstatic.com/recaptcha/other.js', 'https://evil.example/x.js'],
  );
  expect(blocked.results).toEqual(['blocked', 'blocked']);
  expect(blocked.seen).toEqual(
    expect.arrayContaining([
      'https://www.gstatic.com/recaptcha/other.js',
      'https://evil.example/x.js',
    ]),
  );
  expect(requested.filter((url) => /recaptcha|evil/.test(url))).toEqual([]);
});
