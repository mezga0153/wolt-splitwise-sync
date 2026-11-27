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

const woltNameOf = (member) => [member.first_name, member.last_name].filter(Boolean).join(' ');

/**
 * Turn one Wolt group order into an expense paid by me and owed by everyone in it.
 */
const splitOrder = async (orderId, memberResolver) => {
    const order = (await wolt.getOrder(orderId)).order_details[0];

    if (!order.group?.other_members) {
        logger.log(`⏭️  Skipping order ${orderId} - not a group order`);
        return { skipped: true, reason: 'not a group order' };
    }

    const orderDate = new Date(order.payment_time.$date);
    const orderName = `${order.venue_name} ${orderDate.toLocaleString()}`;

    // Amounts are in cents. A person appears once per item they ordered, so sum per member.
    const owedCentsByMember = new Map();
    const addOwed = (woltMember) => {
        const memberId = memberResolver.resolve(woltNameOf(woltMember));
        owedCentsByMember.set(memberId, (owedCentsByMember.get(memberId) || 0) + woltMember.total_share);
        return memberId;
    };

    for (const member of order.group.other_members) addOwed(member);
    const myMembers = [].concat(order.group.my_member);
    const myMemberId = myMembers.map(addOwed)[0];

    const totalCents = [...owedCentsByMember.values()].reduce((a, b) => a + b, 0);
    const splits = [...owedCentsByMember].map(([memberId, owedCents]) => ({
        user_id: memberId,
        paid_share: memberId === myMemberId ? totalCents / 100 : 0,
        owed_share: owedCents / 100,
    }));
    const splitDetails = splits.map(s => ({
        name: memberResolver.nameOf(s.user_id),
        amount: s.owed_share,
        isPayer: s.user_id === myMemberId,
    }));

    const sum = totalCents / 100;
    logger.log(`💰 Processing: ${orderName} (€${sum.toFixed(2)})`);
    await backend.addExpense(orderName, sum, splits, orderDate);

    orderTracker.markOrderAsProcessed(orderId, orderName);
    logger.log(`✓ Added and marked as processed\n`);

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

main().catch(async (error) => {
    logger.error('Sync crashed:', error);
    await emailNotifier.sendErrorEmail('Wolt sync crashed', { error: errorMessage(error) });
    process.exitCode = 1;
});
