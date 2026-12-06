/** Dresses the floating window (lib/float.ts) as the page: its styles, theme, mode and title. */

/** Copies the page's styles into the window (Tailwind and the tokens), rule by rule where readable. */
export function copyStyles(from: Document, to: Document): void {
  for (const sheet of Array.from(from.styleSheets)) {
    try {
      const style = to.createElement('style');
      style.textContent = Array.from(sheet.cssRules)
        .map((rule) => rule.cssText)
        .join('\n');
      to.head.appendChild(style);
    } catch {
      // A sheet from another origin cannot be read: link it instead.
      if (!sheet.href) continue;
      const link = to.createElement('link');
      link.rel = 'stylesheet';
      link.href = sheet.href;
      to.head.appendChild(link);
    }
  }
}

/** Keeps the window's `data-mode`, `data-theme` and `lang` the page's, now and on every change. */
function mirrorAttributes(from: HTMLElement, to: HTMLElement): () => void {
  const copy = (): void => {
    for (const name of ['data-mode', 'data-theme', 'lang', 'class']) {
      const value = from.getAttribute(name);
      if (value === null) to.removeAttribute(name);
      else to.setAttribute(name, value);
    }
  };
  copy();
  const observer = new MutationObserver(copy);
  observer.observe(from, { attributes: true });
  return () => observer.disconnect();
}

/** Styles, theme and title from the page; returns what stops following the page's theme. */
export function dressWindow(pip: Window): () => void {
  copyStyles(document, pip.document);
  pip.document.title = document.title;
  pip.document.body.className = 'h-full bg-card text-body text-foreground';
  return mirrorAttributes(document.documentElement, pip.document.documentElement);
}
