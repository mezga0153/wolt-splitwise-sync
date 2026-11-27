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
 * Create an expense with an unequal split. Throws on failure, so the order isn't marked processed.
 */
const addExpense = async (description, totalAmount, splits, date = new Date(), details = {}) => {
    const expense = await splitwise.createExpense({
        description,
        ...(details.notes && { details: details.notes }),
        group_id: groupId,
        cost: totalAmount.toFixed(2),
        currency_code: 'EUR',
        date: date.toISOString(),
        users: splits.map(({ user_id, paid_share, owed_share }) => ({
            user_id,
            paid_share: paid_share.toFixed(2),
            owed_share: owed_share.toFixed(2),
        })),
    });

    const owedBy = splits.filter(s => s.owed_share > 0 && s.paid_share === 0);
    logger.log(`   ✓ Splitwise expense created: ${expense.description} (€${expense.cost})`);
    logger.log(`     Split among ${splits.length} people - ${owedBy.length} owe the payer`);
};

module.exports = {
    getGroupMembers,
    addExpense,
};
