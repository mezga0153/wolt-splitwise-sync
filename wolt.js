require('dotenv').config();
const { getWoltBearer, WoltLoginRequiredError } = require('./woltAuth');
const logger = require('./logger');

const getBearerToken = () =>
    // A token from .env overrides the saved session (handy for debugging)
    process.env.WOLT_AUTH_BEARER_TOKEN || getWoltBearer();

/**
 * GET a Wolt API endpoint as the logged-in user. On a 401 the access token is refreshed once
 * and the request retried; a second 401 means the session itself is gone.
 */
const woltGet = async (url, params) => {
    const fullUrl = `${url}?${new URLSearchParams(params)}`;
    for (let attempt = 1; ; attempt++) {
        const response = await fetch(fullUrl, {
            headers: {
                accept: 'application/json',
                'app-language': 'en',
                authorization: attempt === 1 ? await getBearerToken() : await getWoltBearer({ forceRefresh: true }),
            },
            signal: AbortSignal.timeout(20000),
        });

        if (response.status === 401 && attempt === 1 && !process.env.WOLT_AUTH_BEARER_TOKEN) continue;
        if (response.status === 401) throw new WoltLoginRequiredError('Wolt API returned 401 Unauthorized');

        const body = await response.json().catch(() => null);
        if (!response.ok || body?.error) {
            throw new Error(`Wolt API ${new URL(url).pathname} failed: HTTP ${response.status}${body?.error ? ` (${body.error})` : ''}`);
        }
        return body;
    }
};

const getOrder = async (orderId) => {
    const data = await woltGet('https://restaurant-api.wolt.com/v2/order_details/by_ids', { purchases: orderId });
    if (!data?.order_details?.length) {
        throw new Error(`No order details found for ${orderId}`);
    }
    return data;
};

/**
 * Returns the purchase IDs of the most recent orders, newest first.
 */
const getOrderHistory = async (limit = 50) => {
    logger.log(`Fetching order history (limit: ${limit})...`);
    const data = await woltGet('https://consumer-api.wolt.com/order-tracking-api/v1/order_history/', { limit });
    const orderIds = (data?.orders || []).map(order => order.purchase_id).filter(Boolean);
    logger.log(`✓ Found ${orderIds.length} orders in history`);
    return orderIds;
};

module.exports = {
    getOrder,
    getOrderHistory,
};
