export function escapeHtml(value: string): string {
  const replacements: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, (character) => replacements[character] ?? character);
}

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px;
    font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #f5f5f4;
    color: #1c1917;
  }
  main {
    width: 100%;
    max-width: 420px;
    background: #ffffff;
    border: 1px solid #e7e5e4;
    border-radius: 16px;
    padding: 28px;
    box-shadow: 0 10px 30px rgba(28, 25, 23, 0.08);
  }
  .badge {
    display: inline-block;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: #57534e;
    background: #f5f5f4;
    border: 1px solid #e7e5e4;
    border-radius: 999px;
    padding: 4px 10px;
    margin-bottom: 16px;
  }
  h1 { font-size: 22px; line-height: 1.25; margin: 0 0 12px; }
  p { margin: 0 0 14px; color: #44403c; }
  .who { font-size: 14px; color: #57534e; }
  .actions { display: flex; flex-direction: column; gap: 10px; margin-top: 22px; }
  button {
    font: inherit;
    font-weight: 600;
    border-radius: 10px;
    padding: 12px 16px;
    cursor: pointer;
    border: 1px solid transparent;
  }
  button.primary { background: #1c1917; color: #fafaf9; }
  button.secondary { background: transparent; color: #44403c; border-color: #d6d3d1; }
  a { color: #1c1917; }
  small { display: block; margin-top: 18px; font-size: 12px; color: #78716c; }
  @media (prefers-color-scheme: dark) {
    body { background: #0c0a09; color: #fafaf9; }
    main { background: #1c1917; border-color: #292524; box-shadow: none; }
    .badge { background: #292524; border-color: #44403c; color: #d6d3d1; }
    p { color: #d6d3d1; }
    .who, small { color: #a8a29e; }
    button.primary { background: #fafaf9; color: #1c1917; }
    button.secondary { color: #e7e5e4; border-color: #44403c; }
    a { color: #fafaf9; }
  }
</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;
}

export function consentPage(options: {
  requestId: string;
  email: string;
  deviceName: string;
}): string {
  const device = escapeHtml(options.deviceName);
  return layout(
    "Link Elgato Key Light to Google",
    `<span class="badge">Elgato Key Light</span>
<h1>Allow Google to control your ${device}?</h1>
<p class="who">Signed in as ${escapeHtml(options.email)}</p>
<p>By signing in, you are authorizing Google to control your devices.</p>
<p>Google will be able to see the light's on/off state, brightness, and color temperature, and change them. No other data is shared.</p>
<form method="post" action="/oauth/authorize">
  <input type="hidden" name="request_id" value="${escapeHtml(options.requestId)}">
  <div class="actions">
    <button class="primary" type="submit" name="decision" value="allow">Allow and link</button>
    <button class="secondary" type="submit" name="decision" value="deny">Cancel</button>
  </div>
</form>
<small>You can unlink at any time in the Google Home app. See <a href="https://policies.google.com/privacy" rel="noopener noreferrer">Google's Privacy Policy</a>.</small>`,
  );
}

export function errorPage(title: string, message: string): string {
  return layout(
    title,
    `<span class="badge">Elgato Key Light</span>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>`,
  );
}
