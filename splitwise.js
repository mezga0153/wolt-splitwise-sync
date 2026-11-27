require('dotenv').config();
const Splitwise = require('splitwise');
const logger = require('./logger');

const splitwise = Splitwise({
    consumerKey: process.env.SPLITWISE_CLIENT_ID,
    consumerSecret: process.env.SPLITWISE_CLIENT_SECRET,
});

const groupId = process.env.SPLITWISE_GROUP_ID;

/**
 * Fetch group members. Returns { "Full Name": userId }.
 */
const getGroupMembers = async () => {
    const group = await splitwise.getGroup({ id: groupId });
    return Object.fromEntries(group.members.map(member => [`${member.first_name} ${member.last_name}`, member.id]));
};

/**
 * Add a Wolt group order as a Splitwise expense. Splitwise has no line items, so each person
 * owes their items plus an equal share of what Wolt charged on top (delivery and fees); the
 * payer comes first and takes the leftover cents. Same split as SplitCodex's Wolt import.
 * Throws on failure, so the order isn't marked processed.
 *
 * @param order    the order trimmed with wolt.toImportOrder
 * @param mapping  Wolt name → Splitwise user id, for every name in the order
 * @param payerId  who paid
 */
const importWoltOrder = async (order, mapping, payerId) => {
    const owedMinor = { [payerId]: 0 };
    for (const member of order.members) {
        const userId = mapping[member.name];
        owedMinor[userId] = (owedMinor[userId] || 0) + member.items.reduce((sum, item) => sum + item.totalMinor, 0);
    }
    const ids = Object.keys(owedMinor);
    const feesMinor = order.totalMinor - Object.values(owedMinor).reduce((a, b) => a + b, 0);
    const base = Math.floor(feesMinor / ids.length);
    ids.forEach((id, i) => { owedMinor[id] += base + (i < feesMinor - base * ids.length ? 1 : 0); });

    const expense = await splitwise.createExpense({
        description: `Wolt - ${order.venueName}`,
        group_id: groupId,
        cost: (order.totalMinor / 100).toFixed(2),
        currency_code: order.currencyCode,
        date: order.date,
        users: ids.map(id => ({
            user_id: id,
            paid_share: (id === payerId ? order.totalMinor / 100 : 0).toFixed(2),
            owed_share: (owedMinor[id] / 100).toFixed(2),
        })),
    });

    logger.log(`   ✓ Splitwise expense created: ${expense.description} (€${expense.cost})`);
    return { status: 'created', owedMinor };
};

module.exports = {
    getGroupMembers,
    importWoltOrder,
};
