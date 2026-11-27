const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');
const net = require('net');
const logger = require('./logger');

const USER_DATA_DIR = path.resolve(__dirname, 'wolt-chrome-profile');
const LOCK_FILE = path.resolve(__dirname, '.wolt-browser-lock');
const TOKEN_CACHE_FILE = path.resolve(__dirname, '.wolt-token-cache.json');
// Only launch Chrome if the cached token is older than this
const TOKEN_CACHE_TTL_MS = 45 * 60 * 1000; // 45 minutes
// Lock timeout: if a lock is older than this, consider it stale
const LOCK_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes

const CHROME_ARGS = [
    '--disable-blink-features=AutomationControlled',
    '--no-default-browser-check',
    '--no-first-run',
    '--disable-features=IsolateOrigins,site-per-process',
    // Prevent SIGABRT crashes on macOS after sleep/wake.
    // Headless Chrome tries to initialize GPU via WindowServer which is
    // briefly unavailable after wake, causing an abort signal.
    '--disable-gpu',
    '--disable-software-rasterizer',
    '--disable-gpu-sandbox',
];

// Playwright's own default Chrome switches, so a Chrome we start ourselves behaves the same.
// Not a public export, hence the direct file load. The fallback keeps the two that matter:
// the profile's cookies are encrypted with the mock keychain, not the real one.
const PLAYWRIGHT_SWITCHES = (() => {
    try {
        const coreDir = path.dirname(require.resolve('playwright-core/package.json'));
        return require(path.join(coreDir, 'lib/server/chromium/chromiumSwitches.js')).chromiumSwitches(false, 'chrome');
    } catch (_) {
        return ['--password-store=basic', '--use-mock-keychain'];
    }
})();

/**
 * Kill any zombie Chrome processes that have our profile directory locked.
 * This prevents "Failed to create ProcessSingleton" errors.
 */
const killZombieChromeProcesses = () => {
    try {
        // Kill any Chrome processes using our profile directory (by command-line match)
        // This catches SIGABRT-crashed processes that didn't clean up properly
        try {
            const profilePathEscaped = USER_DATA_DIR.replace(/'/g, "'\\''");
            // pgrep on macOS to find Chrome processes referencing our profile
            const result = execSync(
                `pgrep -f 'Google Chrome.*${path.basename(USER_DATA_DIR)}' 2>/dev/null || true`,
                { encoding: 'utf8', timeout: 3000 }
            ).trim();
            if (result) {
                const pids = result.split('\n').filter(p => p.trim());
                for (const pid of pids) {
                    try {
                        logger.warn(`Killing zombie Chrome process ${pid}`);
                        process.kill(parseInt(pid), 'SIGKILL');
                    } catch (_) {}
                }
                // Give OS a moment to release file handles
                const wait = Date.now() + 500;
                while (Date.now() < wait) { /* busy wait */ }
            }
        } catch (_) {}

        // Also clean up Chrome's singleton lock files regardless
        const singletonLock = path.join(USER_DATA_DIR, 'SingletonLock');
        if (fs.existsSync(singletonLock)) {
            logger.warn('Removing stale Chrome SingletonLock...');
            try { fs.unlinkSync(singletonLock); } catch (_) {}
            try { fs.unlinkSync(path.join(USER_DATA_DIR, 'SingletonSocket')); } catch (_) {}
            try { fs.unlinkSync(path.join(USER_DATA_DIR, 'SingletonCookie')); } catch (_) {}
        }
    } catch (error) {
        logger.error('Error cleaning zombie Chrome:', error.message);
    }
};

const getFreePort = () => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        server.close(() => resolve(port));
    });
});

/**
 * Start headless Chrome through LaunchServices (`open`) instead of as a child of node, then
 * attach Playwright over CDP. macOS then treats Chrome as its own app rather than something node
 * is doing: no "node tried to access data from other apps" notifications, and it starts in the
 * background without taking focus.
 * Returns { context, close }.
 */
const launchHeadlessChrome = async () => {
    const port = await getFreePort();
    execFileSync('open', [
        '-n', '-g', '-j', '-a', 'Google Chrome', '--args',
        ...PLAYWRIGHT_SWITCHES,
        '--headless',
        '--hide-scrollbars',
        '--mute-audio',
        '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
        ...CHROME_ARGS,
        `--user-data-dir=${USER_DATA_DIR}`,
        `--remote-debugging-port=${port}`,
        'about:blank',
    ], { timeout: 10000 });

    const endpoint = `http://127.0.0.1:${port}`;
    try {
        const deadline = Date.now() + 15000;
        for (;;) {
            try {
                if ((await fetch(`${endpoint}/json/version`)).ok) break;
            } catch (_) {}
            if (Date.now() > deadline) throw new Error(`Chrome did not open debugging port ${port} within 15s`);
            await new Promise(resolve => setTimeout(resolve, 200));
        }

        const browser = await chromium.connectOverCDP(endpoint);
        const close = async () => {
            // browser.close() only disconnects from a CDP-attached browser; ask Chrome itself to quit
            try { await (await browser.newBrowserCDPSession()).send('Browser.close'); } catch (_) {}
            try { await browser.close(); } catch (_) {}
        };
        return { context: browser.contexts()[0], close };
    } catch (error) {
        killZombieChromeProcesses();
        throw error;
    }
};

/**
 * Acquire a file-based lock to prevent concurrent Chrome profile access.
 */
const acquireLock = (caller = 'unknown') => {
    const maxWait = 60000; // 1 minute
    const pollInterval = 2000;
    const start = Date.now();

    while (fs.existsSync(LOCK_FILE)) {
        try {
            const lockData = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
            const lockAge = Date.now() - lockData.timestamp;

            if (lockAge > LOCK_TIMEOUT_MS) {
                logger.warn(`Breaking stale lock (age: ${Math.round(lockAge / 1000)}s, holder: ${lockData.caller}, pid: ${lockData.pid})`);
                fs.unlinkSync(LOCK_FILE);
                break;
            }

            if (Date.now() - start > maxWait) {
                // Force-break the lock rather than failing
                logger.warn(`Force-breaking lock after ${maxWait / 1000}s wait (held by ${lockData.caller} pid ${lockData.pid})`);
                try { fs.unlinkSync(LOCK_FILE); } catch (_) {}
                break;
            }

            logger.log(`Waiting for browser lock (held by ${lockData.caller})...`);
        } catch (err) {
            try { fs.unlinkSync(LOCK_FILE); } catch (_) {}
            break;
        }

        const waitUntil = Date.now() + pollInterval;
        while (Date.now() < waitUntil) { /* busy wait */ }
    }

    fs.writeFileSync(LOCK_FILE, JSON.stringify({
        pid: process.pid,
        caller,
        timestamp: Date.now()
    }), 'utf8');
};

const releaseLock = () => {
    try {
        if (fs.existsSync(LOCK_FILE)) {
            const lockData = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
            if (lockData.pid === process.pid) {
                fs.unlinkSync(LOCK_FILE);
            }
        }
    } catch (_) {
        try { fs.unlinkSync(LOCK_FILE); } catch (_2) {}
    }
};

/**
 * Read cached bearer token from disk.
 * Returns the token if it's still fresh, null otherwise.
 */
const getCachedToken = () => {
    try {
        if (!fs.existsSync(TOKEN_CACHE_FILE)) return null;
        const cache = JSON.parse(fs.readFileSync(TOKEN_CACHE_FILE, 'utf8'));
        const age = Date.now() - cache.timestamp;
        if (age < TOKEN_CACHE_TTL_MS && cache.token) {
            logger.log(`Using cached bearer token (age: ${Math.round(age / 60000)}m)`);
            return cache.token;
        }
        logger.log(`Cached token expired (age: ${Math.round(age / 60000)}m, ttl: ${TOKEN_CACHE_TTL_MS / 60000}m)`);
        return null;
    } catch (_) {
        return null;
    }
};

/**
 * Save bearer token to disk cache.
 */
const cacheToken = (token) => {
    try {
        fs.writeFileSync(TOKEN_CACHE_FILE, JSON.stringify({
            token,
            timestamp: Date.now(),
            cachedAt: new Date().toISOString()
        }), 'utf8');
    } catch (error) {
        logger.error('Error caching token:', error.message);
    }
};

/**
 * Invalidate the cached token (e.g. after a 401 response).
 */
const invalidateCachedToken = () => {
    try {
        if (fs.existsSync(TOKEN_CACHE_FILE)) {
            fs.unlinkSync(TOKEN_CACHE_FILE);
            logger.log('Invalidated cached token');
        }
    } catch (_) {}
};

/**
 * True while `woltAuth.js login` is running, so scheduled syncs leave its Chrome window alone.
 */
const isLoginInProgress = () => {
    try {
        const lockData = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
        if (lockData.caller !== 'login') return false;
        process.kill(lockData.pid, 0); // throws if the login process is gone
        return true;
    } catch (_) {
        return false;
    }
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
 * Opens the profile in plain Chrome (not Playwright-driven) for a manual login. Without Playwright
 * there is no --enable-automation or --disable-extensions, so Google sign-in works and extensions
 * like 1Password (passkeys) load. Waits until the user quits Chrome, or presses Enter.
 */
const loginAndSaveState = async () => {
    logger.log('Opening Chrome browser for manual login...');

    acquireLock('login');
    // Keep the lock fresh so scheduled syncs never consider it stale during a long login
    const heartbeat = setInterval(() => {
        try {
            fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, caller: 'login', timestamp: Date.now() }), 'utf8');
        } catch (_) {}
    }, 30000);

    try {
        killZombieChromeProcesses();
        invalidateCachedToken();
        fs.mkdirSync(USER_DATA_DIR, { recursive: true });
        linkOnePasswordNativeHost();

        execFileSync('open', [
            '-n', '-a', 'Google Chrome', '--args',
            // Same cookie encryption as the headless sync runs, or they can't read this login
            '--password-store=basic',
            '--use-mock-keychain',
            '--no-first-run',
            '--no-default-browser-check',
            `--user-data-dir=${USER_DATA_DIR}`,
            'https://wolt.com/',
        ], { timeout: 10000 });

        let pids = [];
        for (const deadline = Date.now() + 15000; !pids.length && Date.now() < deadline;) {
            await new Promise(resolve => setTimeout(resolve, 500));
            pids = findProfileChromePids();
        }
        if (!pids.length) throw new Error('Chrome did not start');

        logger.log('\n=== MANUAL LOGIN REQUIRED ===');
        logger.log('Log in to Wolt in the Chrome window (1Password can be installed there for passkeys).');
        logger.log('When done, quit Chrome (⌘Q), or press Enter here to close it.\n');

        let enterPressed = false;
        const onData = () => { enterPressed = true; };
        process.stdin.once('data', onData);

        while (findProfileChromePids().length) {
            if (enterPressed) {
                // SIGTERM makes Chrome shut down cleanly and flush cookies to disk
                for (const pid of findProfileChromePids()) {
                    try { process.kill(pid, 'SIGTERM'); } catch (_) {}
                }
                enterPressed = false;
            }
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
        process.stdin.removeListener('data', onData);
        process.stdin.pause();

        logger.log(`✓ Session saved to Chrome profile at ${USER_DATA_DIR}`);
    } finally {
        clearInterval(heartbeat);
        releaseLock();
    }
};

/**
 * Launch Chrome, visit Wolt pages, and extract the bearer token from API requests.
 * This is the ONLY function that opens Chrome (besides login).
 * Returns the bearer token string or throws if session is expired.
 */
const extractBearerFromBrowser = async () => {
    if (!fs.existsSync(USER_DATA_DIR)) {
        throw new Error('No saved session found. Please run: node woltAuth.js login');
    }
    
    if (isLoginInProgress()) {
        throw new Error('Wolt login in progress (npm run wolt:login) - not launching Chrome');
    }

    logger.log('Launching Chrome to extract bearer token...');

    // Clean up zombies before launching
    killZombieChromeProcesses();
    
    acquireLock('extractBearer');
    let context;
    let closeBrowser;
    try {
        ({ context, close: closeBrowser } = await launchHeadlessChrome());

        const page = context.pages()[0] || await context.newPage();
        
        let bearer = null;
        let tokenCaptured = false;
        let apiRequestCount = 0;
        
        // Intercept ALL requests to find Bearer tokens
        page.on('request', request => {
            const url = request.url();
            const headers = request.headers();
            
            if (headers.authorization?.startsWith('Bearer ')) {
                if (!tokenCaptured) {
                    bearer = headers.authorization;
                    tokenCaptured = true;
                    logger.log('✓ Bearer token captured from API request');
                }
            }
            
            if (url.includes('wolt.com') && !url.includes('.js') && !url.includes('.css') && 
                !url.includes('.png') && !url.includes('.svg') && !url.includes('.woff')) {
                apiRequestCount++;
            }
        });
        
        // Log auth-related responses for debugging
        page.on('response', async response => {
            const url = response.url();
            const status = response.status();
            if (status === 401 || status === 403) {
                logger.warn(`⚠️ ${status} response from: ${url.substring(0, 120)}`);
            }
        });
        
        // Visit home page first - SPA initializes and may auto-refresh tokens
        logger.log('Visiting home page...');
        await page.goto('https://wolt.com/', { 
            waitUntil: 'domcontentloaded',
            timeout: 25000 
        });
        await page.waitForTimeout(2000);
        
        // Go to orders page - triggers authenticated API calls
        if (!tokenCaptured) {
            logger.log('Visiting orders page...');
            await page.goto('https://wolt.com/en/account/orders', { 
                waitUntil: 'networkidle',
                timeout: 25000 
            });
            await page.waitForTimeout(2000);
        }
        
        // Try profile page
        if (!tokenCaptured) {
            logger.log('Trying profile page...');
            await page.goto('https://wolt.com/en/account/profile', {
                waitUntil: 'networkidle',
                timeout: 25000
            });
            await page.waitForTimeout(2000);
        }
        
        // Try account page
        if (!tokenCaptured) {
            logger.log('Trying account page...');
            await page.goto('https://wolt.com/en/account', {
                waitUntil: 'networkidle',
                timeout: 25000
            });
            await page.waitForTimeout(2000);
        }
        
        // Check if we got redirected to login
        const currentUrl = page.url();
        const isOnLoginPage = currentUrl.includes('login') || currentUrl.includes('signin');
        
        // Log all cookies for debugging (useful to understand when session will die)
        const cookies = await context.cookies();
        const woltCookies = cookies.filter(c => c.domain.includes('wolt'));
        const cookiesWithExpiry = woltCookies
            .filter(c => c.expires > 0)
            .sort((a, b) => a.expires - b.expires);
        
        if (cookiesWithExpiry.length > 0) {
            const nearestExpiry = new Date(cookiesWithExpiry[0].expires * 1000);
            const daysLeft = Math.round((cookiesWithExpiry[0].expires * 1000 - Date.now()) / (24 * 60 * 60 * 1000));
            logger.log(`Nearest Wolt cookie expiry: ${nearestExpiry.toISOString()} (${daysLeft} days)`);
        }
        
        logger.log(`Browser session: ${apiRequestCount} requests, token captured: ${tokenCaptured}, login redirect: ${isOnLoginPage}`);
        
        await closeBrowser();
        releaseLock();

        if (!bearer) {
            if (isOnLoginPage) {
                throw new Error('Session expired - Wolt redirected to login page. Please run: npm run wolt:login');
            }
            throw new Error(
                `Session expired - no bearer tokens found in ${apiRequestCount} requests. ` +
                'Please log in again: npm run wolt:login'
            );
        }
        
        return bearer;
        
    } catch (error) {
        if (closeBrowser) {
            try { await closeBrowser(); } catch (_) {}
        }
        releaseLock();
        throw error;
    }
};

/**
 * Check if wolt.com is reachable by opening a real TCP connection.
 * DNS-only checks can be fooled by the OS cache when offline.
 * Returns false when the machine has no internet (e.g. sleeping, no network).
 */
const checkInternetConnection = () => {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        const done = (result) => {
            socket.destroy();
            resolve(result);
        };
        socket.setTimeout(5000);
        socket.connect(443, 'wolt.com', () => done(true));
        socket.on('error', () => done(false));
        socket.on('timeout', () => done(false));
    });
};

/**
 * Get the Wolt bearer token. Uses disk cache when possible to minimize Chrome launches.
 * This is the main entry point - call this to get a valid bearer token.
 */
const getWoltBearer = async () => {
    // 1. Try disk cache first
    const cached = getCachedToken();
    if (cached) return cached;
    
    // 2. Cache miss - verify internet before launching Chrome
    const online = await checkInternetConnection();
    if (!online) {
        throw new Error('NO_INTERNET: Cannot reach wolt.com - skipping Chrome launch');
    }
    
    // 3. Launch Chrome to get a fresh token
    const token = await extractBearerFromBrowser();
    
    // 4. Cache the new token
    cacheToken(token);
    
    return token;
};

/**
 * Check if we have a valid saved session (profile directory exists)
 */
const hasValidSession = () => {
    return fs.existsSync(USER_DATA_DIR);
};

/**
 * Refresh is now a no-op alias for getWoltBearer.
 * Kept for backward compatibility with PM2 config / CLI.
 */
const refreshSession = async () => {
    logger.log('Session refresh requested - extracting bearer to verify session health...');
    invalidateCachedToken(); // Force a fresh Chrome launch
    const token = await getWoltBearer();
    logger.log('✓ Session is alive - bearer token obtained');
    return token;
};

/**
 * needsRefresh is no longer used (caching handles freshness).
 * Kept for backward compatibility.
 */
const needsRefresh = () => false;


// CLI interface
if (require.main === module) {
    const command = process.argv[2];
    
    if (command === 'login') {
        loginAndSaveState()
            .then(() => {
                logger.log('\n✓ Login complete! You can now use the app.');
                process.exit(0);
            })
            .catch(error => {
                logger.error('Login failed:', error);
                process.exit(1);
            });
    } else if (command === 'test') {
        // Force fresh extraction (bypass cache) for testing
        invalidateCachedToken();
        getWoltBearer()
            .then(token => {
                logger.log('\n✓ Bearer token retrieved successfully');
                logger.log(`Token length: ${token.length}`);
                logger.log(`Token prefix: ${token.substring(0, 30)}...`);
                process.exit(0);
            })
            .catch(error => {
                logger.error('Failed to get bearer token:', error.message);
                process.exit(1);
            });
    } else if (command === 'refresh') {
        refreshSession()
            .then(() => {
                logger.log('\n✓ Session is healthy!');
                process.exit(0);
            })
            .catch(error => {
                logger.error('Session check failed:', error.message);
                process.exit(1);
            });
    } else if (command === 'cleanup') {
        logger.log('Cleaning up zombie processes and stale locks...');
        killZombieChromeProcesses();
        try { fs.unlinkSync(LOCK_FILE); logger.log('Removed lock file'); } catch (_) {}
        invalidateCachedToken();
        logger.log('✓ Cleanup complete');
        process.exit(0);
    } else {
        logger.log('Usage:');
        logger.log('  node woltAuth.js login   - Open browser for manual login');
        logger.log('  node woltAuth.js test    - Test bearer token extraction (fresh)');
        logger.log('  node woltAuth.js refresh - Verify session is still alive');
        logger.log('  node woltAuth.js cleanup - Kill zombie Chrome processes and clean locks');
        process.exit(1);
    }
}

module.exports = {
    loginAndSaveState,
    getWoltBearer,
    hasValidSession,
    refreshSession,
    needsRefresh,
    invalidateCachedToken,
    checkInternetConnection,
};
