const escapeHtml = value => value
  .replaceAll('&', '&amp;')
  .replaceAll('"', '&quot;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')

/**
 * HTML page shown while the user is redirected once authenticated
 * (the redirect itself is made with the `Refresh` HTTP header, see auth.js).
 * After a short delay, an empty state is shown
 * with a button allowing the user to retry (a user gesture is often required
 * by browsers to open a custom scheme such as a mobile app deep link).
 */
export function renderOAuthForwardPage(url) {
  const href = escapeHtml(url)

  return `<!DOCTYPE html>
<html lang="fr">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <title>Redirection en cours</title>
    <style>
      body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 24px; box-sizing: border-box; }
      main { max-width: 360px; }
      h1 { font-size: 1.25rem; margin: 0 0 8px; }
      p { margin: 0 0 24px; opacity: .7; line-height: 1.4; }
      a.button { display: inline-block; padding: 12px 24px; border-radius: 999px; background: #eab308; color: #000; font-weight: 600; text-decoration: none; }
      .states { display: grid; }
      .states > div { grid-area: 1 / 1; }
      /* Reveal the fallback once the redirect had time to happen, without JS */
      #loading { animation: hide 0s 2s forwards; }
      #fallback { visibility: hidden; animation: show 0s 2s forwards; }
      @keyframes hide { to { visibility: hidden; } }
      @keyframes show { to { visibility: visible; } }
    </style>
  </head>
  <body>
    <main>
      <h1>Redirection en cours</h1>
      <div class="states">
        <div id="loading" aria-live="polite">
          <p>Vous allez être redirigé dans un instant…</p>
        </div>
        <div id="fallback" aria-live="polite">
          <p>Rien ne se passe ?</p>
          <a class="button" href="${href}">Continuer</a>
        </div>
      </div>
    </main>
  </body>
</html>`
}
