// Opens the connection to the media server while the app's scripts download (speed pass,
// 2026-12-05): its address is remembered at sign-in (src/lib/app.ts, SERVER_HINT_KEY). A plain
// script, so it runs before any module; nothing secret is read.
(function () {
  try {
    var origin = localStorage.getItem('renaissance.serverOrigin');
    if (!origin || !/^https?:\/\/[^/]+$/.test(origin)) return;
    // Both pools: the API is fetched with CORS, the audio element streams without.
    ['anonymous', null].forEach(function (cors) {
      var link = document.createElement('link');
      link.rel = 'preconnect';
      link.href = origin;
      if (cors) link.crossOrigin = cors;
      document.head.appendChild(link);
    });
  } catch {
    /* a hint only */
  }
})();
