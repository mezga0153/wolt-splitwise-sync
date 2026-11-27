const fs = require('fs');
const path = require('path');
const wolt = require('./wolt');
const aliases = require('./aliases.json');
const orderTracker = require('./orderTracker');
const emailNotifier = require('./emailNotifier');
const logger = require('./logger');

// Select expense backend: 'splitcodex' (default) or 'splitwise'
const splitTarget = (process.env.SPLIT_TARGET || 'splitcodex').toLowerCase();
const backend = splitTarget === 'splitwise' ? require('./splitwise') : require('./splitcodex');
const backendName = splitTarget === 'splitwise' ? 'Splitwise' : 'SplitCodex';

// Exists while the "log in again" email has been sent, so it goes out once per expiry, not every run
const AUTH_ALERT_MARKER = path.join(__dirname, '.wolt-auth-alert-sent');

// Held while a sync runs. Two syncs at once would both see the same new orders and create
// every expense twice (`pm2 start ecosystem.config.json` starts both apps at the same moment).
const SYNC_LOCK = path.join(__dirname, '.sync.lock');
const SYNC_LOCK_STALE_MS = 15 * 60 * 1000;

const acquireSyncLock = () => {
    try {
        fs.writeFileSync(SYNC_LOCK, String(process.pid), { flag: 'wx' });
        return true;
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
    const holderPid = parseInt(fs.readFileSync(SYNC_LOCK, 'utf8'), 10);
    const holderAlive = (() => {
        try { process.kill(holderPid, 0); return true; } catch (_) { return false; }
    })();
    const age = Date.now() - fs.statSync(SYNC_LOCK).mtimeMs;
    if (holderAlive && age < SYNC_LOCK_STALE_MS) return false;
    // The previous holder died without cleaning up; take over
    fs.writeFileSync(SYNC_LOCK, String(process.pid));
    return true;
};

const releaseSyncLock = () => {
    try {
        if (fs.readFileSync(SYNC_LOCK, 'utf8') === String(process.pid)) fs.unlinkSync(SYNC_LOCK);
    } catch (_) {}
};

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

const isLoginRequired = (error) => error?.code === 'WOLT_LOGIN_REQUIRED';

// fetch() rejects with a TypeError on DNS/connection failures and a TimeoutError on timeouts
const isNetworkError = (error) =>
    error?.name === 'TimeoutError' || (error instanceof TypeError && error.message === 'fetch failed');

// Case- and diacritic-insensitive, and ignores the " undefined" Wolt used to put in place of a missing last name
const normalizeName = (name) => String(name)
    .replace(/ undefined$/i, '')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .trim().toLowerCase();

const alertLoginRequired = async (error) => {
    if (fs.existsSync(AUTH_ALERT_MARKER)) {
        logger.log('Login-required email was already sent for this expiry, not sending again.');
        return;
    }
    if (await emailNotifier.sendAuthErrorEmail('Wolt session expired', errorMessage(error))) {
        fs.writeFileSync(AUTH_ALERT_MARKER, new Date().toISOString());
    }
};

/**
 * Returns resolveMember(woltName) -> backend user id, using aliases.json and the backend's group members.
 */
const createMemberResolver = (members) => {
    const memberIdByName = new Map(Object.entries(members).map(([name, id]) => [normalizeName(name), id]));
    const memberNameById = new Map(Object.entries(members).map(([name, id]) => [id, name]));
    const aliasTargetByName = new Map();
    for (const [target, woltNames] of Object.entries(aliases)) {
        for (const woltName of woltNames) aliasTargetByName.set(normalizeName(woltName), target);
    }

    const resolve = (woltName) => {
        const lookupName = aliasTargetByName.get(normalizeName(woltName)) || woltName;
        const memberId = memberIdByName.get(normalizeName(lookupName));
        if (memberId === undefined) {
            logger.error(`\n❌ ERROR: Could not find a ${backendName} member for Wolt name "${woltName}" (looked for "${lookupName}")`);
            logger.error(`   Available members: ${Object.keys(members).join(', ')}`);
            logger.error(`   💡 Add a mapping in aliases.json: "<member name>": ["${woltName}"]\n`);
            throw new Error(`Missing user mapping for: ${woltName}`);
        }
        return memberId;
    };
    return { resolve, nameOf: (memberId) => memberNameById.get(memberId) };
};

/**
 * Add one Wolt group order as an expense: every item for whoever ordered it, delivery and fees
 * split equally, paid by the order's host. SplitCodex does the split itself (its Wolt import).
 */
const splitOrder = async (orderId, memberResolver) => {
    const woltOrder = (await wolt.getOrder(orderId)).order_details[0];

    if (!woltOrder.group?.other_members) {
        logger.log(`⏭️  Skipping order ${orderId} - not a group order`);
        return { skipped: true, reason: 'not a group order' };
    }

    const order = wolt.toImportOrder(woltOrder);
    // Throws "Missing user mapping" for a name aliases.json doesn't cover
    const mapping = Object.fromEntries(order.members.map(m => [m.name, memberResolver.resolve(m.name)]));
    // The host started the order and paid for it; my_member comes first if Wolt names no host
    const host = order.members.find(m => m.isHost) ?? order.members[0];
    const payerId = mapping[host.name];

    const orderName = `${order.venueName} ${order.date}`;
    const sum = order.totalMinor / 100;
    logger.log(`💰 Processing: ${orderName} (€${sum.toFixed(2)})`);
    const { owedMinor } = await backend.importWoltOrder(order, mapping, payerId);

    orderTracker.markOrderAsProcessed(orderId, orderName);
    logger.log(`✓ Added and marked as processed\n`);

    const splitDetails = Object.entries(owedMinor).map(([userId, cents]) => ({
        name: memberResolver.nameOf(userId),
        amount: cents / 100,
        isPayer: userId === payerId,
    }));
    return { orderName, sum, splitDetails };
};

const main = async () => {
    logger.log(`=== Wolt to ${backendName} Sync ===\n`);

    let orderIds;
    try {
        orderIds = await wolt.getOrderHistory(50);
    } catch (error) {
        logger.error('Failed to fetch order history:', errorMessage(error));
        if (isNetworkError(error)) {
            logger.log('Offline or network error - skipping sync without notification.');
            return;
        }
        if (isLoginRequired(error)) {
            await alertLoginRequired(error);
        } else {
            await emailNotifier.sendErrorEmail('Wolt sync failed', { error: errorMessage(error) });
        }
        process.exitCode = 1;
        return;
    }
    // Wolt works again, so a future expiry should send a fresh alert
    fs.rmSync(AUTH_ALERT_MARKER, { force: true });

    const processedIds = orderTracker.getProcessedOrderIds();
    const newOrderIds = orderIds.filter(id => !orderTracker.isOrderProcessed(id));

    logger.log(`\n📊 Order Summary:`);
    logger.log(`   Total orders in history: ${orderIds.length}`);
    logger.log(`   Already processed: ${processedIds.length}`);
    logger.log(`   New orders to process: ${newOrderIds.length}\n`);

    if (newOrderIds.length === 0) {
        logger.log('✓ No new orders to process. All caught up!');
        return;
    }

    const memberResolver = createMemberResolver(await backend.getGroupMembers());

    let successCount = 0;
    let skipCount = 0;
    let errorCount = 0;
    const processedDetails = [];

    // Oldest first, so expenses are created in the order they happened
    for (const orderId of [...newOrderIds].reverse()) {
        try {
            const result = await splitOrder(orderId, memberResolver);
            if (result.skipped) {
                skipCount++;
                orderTracker.markOrderAsProcessed(orderId, result.reason);
            } else {
                successCount++;
                processedDetails.push(result);
            }
        } catch (error) {
            const msg = errorMessage(error);
            logger.error(`❌ Error processing order ${orderId}:`, msg);

            if (isLoginRequired(error) || isNetworkError(error)) {
                // Every remaining order would fail the same way; they'll be picked up next run
                if (isLoginRequired(error)) await alertLoginRequired(error);
                errorCount++;
                break;
            }

            // A missing alias won't fix itself on a retry - mark the order as
            // skipped so it doesn't fail (and email) on every run from now on
            if (msg.startsWith('Missing user mapping for:')) {
                orderTracker.markOrderAsSkipped(orderId, msg);
                skipCount++;
                logger.log(`⏭️  Marked order ${orderId} as skipped - it won't be retried.`);
                logger.log(`   To retry after adding the alias: node manageOrders.js remove ${orderId}\n`);
                await emailNotifier.sendErrorEmail(`Order ${orderId} skipped: ${msg}`, {
                    order_id: orderId,
                    error: msg,
                    solution: `Add the name to aliases.json, then run: node manageOrders.js remove ${orderId}`,
                });
            } else {
                errorCount++;
                await emailNotifier.sendErrorEmail(`Failed to process order ${orderId}: ${msg}`, { order_id: orderId, error: msg });
            }
        }
        await wait(1000); // Avoid Wolt rate limits
    }

    logger.log('\n=== Summary ===');
    logger.log(`✓ Successfully processed: ${successCount}`);
    logger.log(`⏭️  Skipped: ${skipCount}`);
    logger.log(`❌ Errors: ${errorCount}`);

    if (successCount > 0 || errorCount > 0) {
        await emailNotifier.sendSuccessEmail({
            totalOrders: orderIds.length,
            alreadyProcessed: processedIds.length,
            newOrders: newOrderIds.length,
            successCount,
            skipCount,
            errorCount,
            processedDetails,
        });
    }
};

if (!acquireSyncLock()) {
    logger.log('Another sync is already running, skipping this one.');
} else {
    main()
        .catch(async (error) => {
            logger.error('Sync crashed:', error);
            await emailNotifier.sendErrorEmail('Wolt sync crashed', { error: errorMessage(error) });
            process.exitCode = 1;
        })
        .finally(releaseSyncLock);
}
