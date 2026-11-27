require('dotenv').config();
const crypto = require('crypto');
const logger = require('./logger');

const baseURL = process.env.SPLITCODEX_URL || 'https://split.coincodex.com';
const apiKey = process.env.SPLITCODEX_API_KEY;
const groupId = process.env.SPLITCODEX_GROUP_ID;

const request = async (method, urlPath, { body, headers } = {}) => {
    const response = await fetch(`${baseURL}/api${urlPath}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            ...headers,
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
        const detail = data ? JSON.stringify(data) : response.statusText;
        throw new Error(`SplitCodex ${method} ${urlPath} failed: HTTP ${response.status} ${detail}`);
    }
    return data;
};

/**
 * Fetch group members. Returns { "Full Name": userId } matching splitwise.js interface.
 */
const getGroupMembers = async () => {
    const { group } = await request('GET', `/groups/${groupId}`);
    return Object.fromEntries(group.members.map(member => [member.name, member.userId]));
};

/**
 * Turn the expense into an itemised (by_item) one, so SplitCodex shows who had what.
 * PATCH with items rewrites the split and the lines in one transaction on the server.
 */
const itemizeExpense = async (expenseId, items, shares) => {
    // Each person's lines must add up to exactly what they owe, or itemising would change balances
    const owedFromItems = {};
    for (const item of items) {
        for (const userId of item.assignees) {
            const owed = item.assigneeAmountsMinor?.[userId] ?? item.totalMinor / item.assignees.length;
            owedFromItems[userId] = (owedFromItems[userId] || 0) + owed;
        }
    }
    const mismatch = Object.keys({ ...shares, ...owedFromItems })
        .find(userId => Number(shares[userId] || 0) !== (owedFromItems[userId] || 0));
    if (mismatch) {
        logger.warn('   ⚠️  Wolt items don\'t add up to the shares, keeping the plain split');
        return;
    }

    const participantIds = Object.keys(shares);
    await request('PATCH', `/groups/${groupId}/expenses/${expenseId}`, {
        body: {
            splitDef: { type: 'by_item', defaultParticipantIds: participantIds },
            items,
            allParticipantIds: participantIds,
        },
    });
    logger.log(`     Itemised: ${items.length} lines`);
};

/**
 * Create an expense in SplitCodex.
 * Matches splitwise.js interface: addExpense(description, totalAmount, splits, date, details)
 * where splits = [{ user_id, paid_share, owed_share }] with amounts in EUR (decimal), and
 * details = { notes, items: [{ description, quantity, unitPriceMinor, totalMinor, assignees, assigneeAmountsMinor? }] }.
 */
const addExpense = async (description, totalAmount, splits, date = new Date(), details = {}) => {
    // Unequal split; shares are minor units as numeric strings
    const shares = {};
    for (const s of splits) {
        if (s.owed_share > 0) shares[s.user_id] = String(Math.round(s.owed_share * 100));
    }
    // The sum of the shares is the authoritative total, and the payer pays exactly that
    const totalMinor = Object.values(shares).reduce((a, b) => a + Number(b), 0);
    const payers = splits
        .filter(s => s.paid_share > 0)
        .map(s => ({ userId: s.user_id, amountMinor: String(totalMinor) }));

    let expense;
    try {
        ({ expense } = await request('POST', `/groups/${groupId}/expenses`, {
            body: {
                description,
                amountMinor: totalMinor,
                date: date.toLocaleDateString('sv-SE'), // YYYY-MM-DD in local time
                splitDef: { type: 'unequal', shares },
                payers,
                ...(details.notes && { notes: details.notes.slice(0, 1000) }),
            },
            headers: { 'Idempotency-Key': crypto.randomUUID() },
        }));
    } catch (error) {
        logger.error('Error creating SplitCodex expense:', error.message);
        throw error;
    }

    const owedBy = splits.filter(s => s.owed_share > 0 && s.paid_share === 0);
    logger.log(`   ✓ SplitCodex expense created: ${description} (€${totalAmount.toFixed(2)})`);
    logger.log(`     Split among ${splits.length} people - ${owedBy.length} owe the payer`);

    // Best effort: the expense already exists with correct amounts, so a failure here must not
    // throw (the order would be retried and the expense created twice)
    if (details.items?.length) {
        try {
            await itemizeExpense(expense.id, details.items, shares);
        } catch (error) {
            logger.warn('   ⚠️  Could not itemise the expense, keeping the plain split:', error.message);
        }
    }
};

module.exports = {
    getGroupMembers,
    addExpense,
};
