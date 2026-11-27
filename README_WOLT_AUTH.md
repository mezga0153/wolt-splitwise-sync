# Wolt Authentication

The sync talks to Wolt's API as you, using the same tokens Wolt's website uses:

- an **access token** (a JWT, valid ~30 minutes), sent as `Authorization: Bearer ...`
- a **refresh token**, traded at `https://authentication.wolt.com/v1/wauth2/access_token`
  (`grant_type=refresh_token`) for a new access token **and a new refresh token**

No browser runs during a sync. Chrome is only used once, to log in.

## Logging in

```bash
npm run wolt:login
```

1. Google Chrome opens on its own profile (`wolt-chrome-profile/`) at wolt.com. It's plain
   Chrome, not driven by Playwright, so Google sign-in works and extensions load. To use a
   1Password passkey, install the 1Password extension in that window once; the login script
   links it to the 1Password desktop app automatically.
2. Log in to Wolt.
3. Quit Chrome (⌘Q), or press Enter in the terminal.
4. The script reads Wolt's token cookies (`__wtoken`, `__wrtoken`) from the profile and saves
   them to `.wolt-session.json`.

Check the saved session at any time (this does a real token refresh):

```bash
npm run wolt:test
```

## How a sync authenticates

1. Read `.wolt-session.json`. If the access token has more than 2 minutes left, use it.
2. Otherwise POST the refresh token to Wolt, and atomically rewrite `.wolt-session.json` with the
   new access and refresh tokens. A lock file (`.wolt-refresh.lock`) makes sure two processes
   never spend the same refresh token: Wolt rotates it, so the old one stops working.
3. If Wolt rejects the refresh token, the session is gone: the sync sends **one** "log in again"
   email (`.wolt-auth-alert-sent` marks it as sent until a sync succeeds again) and exits.

Network errors and timeouts are treated as "offline" and don't send email.

## Files

| File | What it is |
| --- | --- |
| `woltAuth.js` | Login and token refresh |
| `.wolt-session.json` | Access + refresh token. **Treat it like a password** (gitignored, mode 600) |
| `wolt-chrome-profile/` | Chrome profile used for logging in (gitignored) |

## Troubleshooting

**"No saved Wolt session"** or **"Wolt rejected the refresh token"**: run `npm run wolt:login`.

**"Chrome is already running on the Wolt profile"**: quit the Chrome window that's using
`wolt-chrome-profile/` and run the login again.

**"No Wolt login found in the browser profile"**: the login didn't finish before Chrome was
closed. Run `npm run wolt:login` and make sure you're logged in on wolt.com before quitting.

**Debugging with a specific token**: set `WOLT_AUTH_BEARER_TOKEN="Bearer ..."` in `.env` to bypass
the saved session.
