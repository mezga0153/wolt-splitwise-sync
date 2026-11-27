require('dotenv').config();
const logger = require('./logger');

const baseURL = process.env.SPLITCODEX_URL || 'https://split.coincodex.com';
const apiKey = process.env.SPLITCODEX_API_KEY;
const groupId = process.env.SPLITCODEX_GROUP_ID;

const request = async (method, urlPath, body) => {
    const response = await fetch(`${baseURL}/api${urlPath}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, ok: response.ok, data };
};

const fail = (method, urlPath, { status, data }) =>
    new Error(`SplitCodex ${method} ${urlPath} failed: HTTP ${status} ${data ? JSON.stringify(data) : ''}`);

/**
 * Fetch group members. Returns { "Full Name": userId }.
 */
const getGroupMembers = async () => {
    const response = await request('GET', `/groups/${groupId}`);
    if (!response.ok) throw fail('GET', `/groups/${groupId}`, response);
    return Object.fromEntries(response.data.group.members.map(member => [member.name, member.userId]));
};

/**
 * Add a Wolt group order through SplitCodex's Wolt import, which itemises it (every item for
 * whoever ordered it, delivery and fees split equally) and refuses an order it already has.
 *
 * @param order    the order trimmed with wolt.toImportOrder
 * @param mapping  Wolt name → SplitCodex user id, for every name in the order
 * @param payerId  who paid
 * @returns {{ status: 'created' | 'duplicate', owedMinor: Record<string, number> }}
 */
const importWoltOrder = async (order, mapping, payerId) => {
    const path = `/groups/${groupId}/imports/wolt`;
    const response = await request('POST', path, { order, mapping, payerUserId: payerId });
    if (response.status !== 201 && response.status !== 409) throw fail('POST', path, response);

    const status = response.status === 201 ? 'created' : 'duplicate';
    const expense = await request('GET', `/groups/${groupId}/expenses/${response.data.expenseId}`);
    const owedMinor = expense.ok
        ? Object.fromEntries(expense.data.expense.participants.map(p => [p.userId, p.owedMinor]))
        : {};

    logger.log(status === 'created'
        ? '   ✓ SplitCodex expense created (itemised)'
        : '   ✓ Already in SplitCodex, not added again');
    return { status, owedMinor };
};

module.exports = {
    getGroupMembers,
    importWoltOrder,
};
