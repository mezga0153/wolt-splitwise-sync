const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const logger = require('./logger');

/**
 * Wolt auth without a browser per run.
 *
 * Wolt's web app keeps a short-lived access token (~30 min) and a refresh token in cookies.
 * `login` lets you sign in with plain Chrome once, then copies both tokens into SESSION_FILE.
 * Every sync after that trades the refresh token for a fresh access token with one HTTP call.
 * Wolt rotates the refresh token on every refresh, so SESSION_FILE is always rewritten
 * atomically, and only one process may refresh at a time.
 */

const USER_DATA_DIR = path.resolve(__dirname, 'wolt-chrome-profile');
const SESSION_FILE = path.resolve(__dirname, '.wolt-session.json');
const REFRESH_LOCK_FILE = path.resolve(__dirname, '.wolt-refresh.lock');
const TOKEN_URL = 'https://authentication.wolt.com/v1/wauth2/access_token';
// Refresh this long before the access token actually expires
const EXPIRY_MARGIN_MS = 2 * 60 * 1000;
const LOGIN_HINT = 'Please log in again: npm run wolt:login';

class WoltLoginRequiredError extends Error {
    constructor(message) {
        super(`${message}. ${LOGIN_HINT}`);
        this.name = 'WoltLoginRequiredError';
        this.code = 'WOLT_LOGIN_REQUIRED';
    }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const readSession = () => {
    try {
        return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    } catch (_) {
        return null;
    }
};

const writeSession = (session) => {
    const tmp = `${SESSION_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...session, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, SESSION_FILE);
};

const accessTokenExpiry = (accessToken) => {
    try {
        return JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url')).exp * 1000;
    } catch (_) {
        return 0;
    }
};

/**
 * Run fn while holding an exclusive lock, so two processes never spend the same refresh token.
 */
const withRefreshLock = async (fn) => {
    const deadline = Date.now() + 30000;
    for (;;) {
        try {
            fs.writeFileSync(REFRESH_LOCK_FILE, String(process.pid), { flag: 'wx' });
            break;
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const age = Date.now() - fs.statSync(REFRESH_LOCK_FILE, { throwIfNoEntry: false })?.mtimeMs;
            if (age > 60000 || Date.now() > deadline) {
                try { fs.unlinkSync(REFRESH_LOCK_FILE); } catch (_) {}
            } else {
                await sleep(250);
            }
        }
    }
    try {
        return await fn();
    } finally {
        try { fs.unlinkSync(REFRESH_LOCK_FILE); } catch (_) {}
    }
};

const refreshAccessToken = async (refreshToken) => {
    const response = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
        signal: AbortSignal.timeout(15000),
    });
    const body = await response.json().catch(() => null);

    if (response.status === 400 || response.status === 401 || response.status === 403) {
        throw new WoltLoginRequiredError(`Wolt rejected the refresh token (HTTP ${response.status}${body?.error ? `, ${body.error}` : ''})`);
    }
    if (!response.ok || !body?.access_token) {
        throw new Error(`Wolt token refresh failed: HTTP ${response.status}`);
    }
    return body;
};

/**
 * Returns a valid "Bearer ..." authorization header value, refreshing it when needed.
 * Throws WoltLoginRequiredError when the session is gone and only a new login can fix it.
 */
const getWoltBearer = async ({ forceRefresh = false } = {}) => {
    const isFresh = s => s?.accessToken && accessTokenExpiry(s.accessToken) - EXPIRY_MARGIN_MS > Date.now();

    let session = readSession();
    if (!session?.refreshToken) {
        throw new WoltLoginRequiredError('No saved Wolt session');
    }
    if (!forceRefresh && isFresh(session)) {
        return `Bearer ${session.accessToken}`;
    }

    return withRefreshLock(async () => {
        // Another process may have refreshed while we waited for the lock
        session = readSession();
        if (!forceRefresh && isFresh(session)) {
            return `Bearer ${session.accessToken}`;
        }

        logger.log('Refreshing Wolt access token...');
        const tokens = await refreshAccessToken(session.refreshToken);
        writeSession({
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token || session.refreshToken,
        });
        const minutes = Math.round((accessTokenExpiry(tokens.access_token) - Date.now()) / 60000);
        logger.log(`✓ Got a new Wolt access token (valid ${minutes}m)`);
        return `Bearer ${tokens.access_token}`;
    });
};

/**
 * PIDs of the main (non-helper) Chrome process running on our profile.
 */
const findProfileChromePids = () => {
    const escapedDir = USER_DATA_DIR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
        return execFileSync('pgrep', ['-f', `Contents/MacOS/Google Chrome .*--user-data-dir=${escapedDir}`], { encoding: 'utf8', timeout: 3000 })
            .split('\n').map(p => parseInt(p, 10)).filter(Boolean);
    } catch (_) {
        return []; // pgrep exits 1 when nothing matches
    }
};

/**
 * Make the 1Password extension able to talk to the desktop app. With a custom --user-data-dir,
 * Chrome looks for native messaging manifests inside that directory, not the default one.
 */
const linkOnePasswordNativeHost = () => {
    const manifest = 'com.1password.1password.json';
    const source = path.join(process.env.HOME || '', 'Library/Application Support/Google/Chrome/NativeMessagingHosts', manifest);
    if (!fs.existsSync(source)) return;
    const targetDir = path.join(USER_DATA_DIR, 'NativeMessagingHosts');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.copyFileSync(source, path.join(targetDir, manifest));
};

/**
 * Open the profile in plain Chrome (not Playwright-driven) and wait until the user quits it.
 * Without Playwright there is no --enable-automation or --disable-extensions, so Google sign-in
 * works and 1Password (passkeys) can be used.
 */
const runInteractiveChrome = async () => {
    if (findProfileChromePids().length) {
        throw new Error('Chrome is already running on the Wolt profile - quit that window first');
    }
    fs.mkdirSync(USER_DATA_DIR, { recursive: true });
    linkOnePasswordNativeHost();

    execFileSync('open', [
        '-n', '-a', 'Google Chrome', '--args',
        // Same cookie encryption Playwright uses, so importSessionFromProfile can read this login
        '--password-store=basic',
        '--use-mock-keychain',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${USER_DATA_DIR}`,
        'https://wolt.com/',
    ], { timeout: 10000 });

    for (const deadline = Date.now() + 15000; !findProfileChromePids().length;) {
        if (Date.now() > deadline) throw new Error('Chrome did not start');
        await sleep(500);
    }

    logger.log('\n=== MANUAL LOGIN REQUIRED ===');
    logger.log('Log in to Wolt in the Chrome window (1Password can be installed there for passkeys).');
    logger.log('When done, quit Chrome (⌘Q), or press Enter here to close it.\n');

    let enterPressed = false;
    const onData = () => { enterPressed = true; };
    process.stdin.on('data', onData);
    while (findProfileChromePids().length) {
        if (enterPressed) {
            // SIGTERM makes Chrome shut down cleanly and flush cookies to disk
            for (const pid of findProfileChromePids()) {
                try { process.kill(pid, 'SIGTERM'); } catch (_) {}
            }
            enterPressed = false;
        }
        await sleep(1000);
    }
    process.stdin.removeListener('data', onData);
    process.stdin.pause();
};

/**
 * Copy Wolt's tokens out of the Chrome profile's cookies into SESSION_FILE.
 */
const importSessionFromProfile = async () => {
    const context = await chromium.launchPersistentContext(USER_DATA_DIR, { channel: 'chrome', headless: true });
    let cookies;
    try {
        cookies = await context.cookies('https://wolt.com');
    } finally {
        await context.close();
    }

    const cookieJson = (name) => {
        const cookie = cookies.find(c => c.name === name);
        try {
            return cookie && JSON.parse(decodeURIComponent(cookie.value));
        } catch (_) {
            return null;
        }
    };
    const refreshToken = cookieJson('__wrtoken');
    const accessToken = cookieJson('__wtoken')?.accessToken;

    if (typeof refreshToken !== 'string' || !refreshToken) {
        throw new Error('No Wolt login found in the browser profile - did the login finish?');
    }
    writeSession({ accessToken, refreshToken });
};

const login = async () => {
    await runInteractiveChrome();
    await withRefreshLock(importSessionFromProfile);
    logger.log(`✓ Wolt session saved to ${path.basename(SESSION_FILE)}`);
};

// CLI interface
if (require.main === module) {
    const commands = {
        login: async () => {
            await login();
            logger.log('\n✓ Login complete! You can now use the app.');
        },
        // Force a real refresh, to prove the saved session still works
        test: async () => {
            await getWoltBearer({ forceRefresh: true });
            logger.log('\n✓ Wolt session works');
        },
    };
    const command = commands[process.argv[2]];

    if (!command) {
        logger.log('Usage:');
        logger.log('  node woltAuth.js login - Log in to Wolt in Chrome and save the session');
        logger.log('  node woltAuth.js test  - Refresh the access token to check the session works');
        process.exit(1);
    }
    command()
        .then(() => process.exit(0))
        .catch(error => {
            logger.error(`${process.argv[2]} failed:`, error.message);
            process.exit(1);
        });
}

module.exports = {
    getWoltBearer,
    WoltLoginRequiredError,
};
