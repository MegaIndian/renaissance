import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { RouterProvider } from 'react-router';

import { startApp } from './lib/app';
import { installErrorReporting } from './lib/errors';
import { i18n, i18nReady, loadStrings } from './lib/i18n';
import { applyDocumentAttributes } from './lib/settings';
import { applyStoredTheme } from './lib/theme-boot';
import { registerShellCache } from './lib/sw';
import './styles.css';
import { router } from './router';

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, retry: 1 } },
});

installErrorReporting();
applyDocumentAttributes();
applyStoredTheme();
startApp(queryClient);
registerShellCache();

const container = document.getElementById('root');
if (!container) throw new Error('#root is missing from index.html');

// Opening on Home: its strings start beside the shell's instead of after the first render.
if (window.location.pathname === '/') void loadStrings(['home']).catch(() => undefined);

// The chosen language's shell strings first (one small chunk for Gujarati, nothing for English),
// then paint. Every screen brings its own namespace; the frame and the player never wait for one.
void i18nReady.then(() => {
  createRoot(container).render(
    <StrictMode>
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </I18nextProvider>
    </StrictMode>,
  );
});
