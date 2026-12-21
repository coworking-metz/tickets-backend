import {theme} from '../emails/layout.js'
import {t} from '../i18n/index.js'

const escapeHtml = value => value
  .replaceAll('&', '&amp;')
  .replaceAll('"', '&quot;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')

export function renderOAuthForwardPage(url, locale) {
  const href = escapeHtml(url)
  const text = key => t(locale, `pages.oauthForward.${key}`)

  return `<!DOCTYPE html>
<html lang="${locale}">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <title>${text('title')}</title>
    <style>
      body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 24px; box-sizing: border-box; }
      main { max-width: 360px; }
      h1 { font-size: 1.25rem; margin: 0 0 8px; }
      p { margin: 0 0 24px; opacity: .7; line-height: 1.4; }
      a.button { display: inline-block; padding: 12px 24px; border-radius: 999px; background: ${theme.meatBrown}; color: ${theme.black}; font-weight: 600; text-decoration: none; transition: background-color 100ms ease-in; }
      a.button:hover { background: ${theme.maizeCrayola}; }
      a.button:active { background: ${theme.peachYellow}; }
      a.button:focus-visible { outline: 2px solid transparent; box-shadow: 0 0 0 2px Canvas, 0 0 0 4px ${theme.meatBrown}; }
      .states { display: grid; }
      .states > div { grid-area: 1 / 1; }

      #loading { animation: hide 0s 2s forwards; }
      #fallback { visibility: hidden; animation: show 0s 2s forwards; }
      @keyframes hide { to { visibility: hidden; } }
      @keyframes show { to { visibility: visible; } }
    </style>
  </head>
  <body>
    <main>
      <h1>${text('title')}</h1>
      <div class="states">
        <div id="loading" aria-live="polite">
          <p>${text('loading')}</p>
        </div>
        <div id="fallback" aria-live="polite">
          <p>${text('fallback')}</p>
        </div>
      </div>
      <a class="button" href="${href}">${text('button')}</a>
    </main>
  </body>
</html>`
}
