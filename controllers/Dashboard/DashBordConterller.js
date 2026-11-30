const mongoose = require('mongoose');
const Order = require('../../models/Order');
const CustomerProduct = require('../../models/CustomerProduct');
const Expense = require('../../models/Expenses');
const Customer = require('../../models/Customer');
const Product = require('../../models/Product');

const ALLOWED_PERIODS = new Set([3, 6, 12]);
const ALLOWED_EXPENSE_TYPES = new Set([
  'salary',
  'officeRent',
  'internet',
  'officeMaintenance',
  'furniture',
  'other',
]);
const EXPENSE_LABELS = Object.freeze({
  salary: 'Salaries',
  officeRent: 'Rent & Utilities',
  internet: 'Hosting & Tools',
  officeMaintenance: 'Office Maintenance',
  furniture: 'Furniture',
  other: 'Other',
});

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_CUSTOM_RANGE_DAYS = 731; // 2 years hard cap to prevent unbounded scans
const MAX_SEARCH_LENGTH = 100;
const DB_MAX_TIME_MS = 10000;

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const parseIsoDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    return null;
  }
  return date;
};

const parsePaginationLimit = (rawLimit) => {
  if (rawLimit === undefined) return DEFAULT_LIMIT;
  const parsed = Number(rawLimit);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) return null;
  return parsed;
};

const parseObjectId = (value) => {
  if (!value || value === 'all') return null;
  if (typeof value !== 'string' || !mongoose.Types.ObjectId.isValid(value)) return false;
  return new mongoose.Types.ObjectId(value);
};

const buildMonthSlots = (startDate, monthCount) => {
  const slots = [];
  const startYear = startDate.getUTCFullYear();
  const startMonth = startDate.getUTCMonth();

  for (let i = 0; i < monthCount; i += 1) {
    const d = new Date(Date.UTC(startYear, startMonth + i, 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const label = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
    slots.push({ key, label });
  }
  return slots;
};

/**
 * Resolves [currentStart, currentEnd) and [priorStart, currentStart) in UTC.
 */
const resolveDateWindow = (query) => {
  const { period, startDate: rawStart, endDate: rawEnd } = query;

  if (rawStart || rawEnd) {
    const start = parseIsoDate(rawStart);
    const end = parseIsoDate(rawEnd);
    if (!start || !end || start > end) {
      return { error: 'Provide valid startDate and endDate in YYYY-MM-DD format.' };
    }
    const diffDays = Math.ceil((end - start) / (24 * 60 * 60 * 1000)) + 1;
    if (diffDays > MAX_CUSTOM_RANGE_DAYS) {
      return { error: `Date range cannot exceed ${MAX_CUSTOM_RANGE_DAYS} days.` };
    }
    const currentEnd = new Date(end.getTime() + 24 * 60 * 60 * 1000);
    const priorStart = new Date(start.getTime() - diffDays * 24 * 60 * 60 * 1000);
    return {
      mode: 'custom',
      periodMonths: Math.max(1, Math.round(diffDays / 30)),
      currentStart: start,
      currentEnd,
      priorStart,
    };
  }

  const periodMonths = period === undefined ? 6 : Number(period);
  if (!ALLOWED_PERIODS.has(periodMonths)) {
    return { error: 'Period must be 3, 6, or 12 months.' };
  }

  const now = new Date();
  const currentEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const currentStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1 - periodMonths, 1));
  const priorStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1 - periodMonths * 2, 1));

  return {
    mode: 'months',
    periodMonths,
    currentStart,
    currentEnd,
    priorStart,
  };
};

/**
 * Normalizes Order/CustomerProduct date strings (YYYY-MM-DD or DD-MM-YYYY) or falls back to createdAt.
 */
const buildNormalizedOrderDateExpr = (dateField, fallbackField = '$createdAt') => ({
  $let: {
    vars: {
      isoParsed: {
        $dateFromString: {
          dateString: { $substrCP: [{ $ifNull: [dateField, ''] }, 0, 10] },
          format: '%Y-%m-%d',
          onError: null,
          onNull: null,
        },
      },
      dmyParsed: {
        $dateFromString: {
          dateString: { $substrCP: [{ $ifNull: [dateField, ''] }, 0, 10] },
          format: '%d-%m-%Y',
          onError: null,
          onNull: null,
        },
      },
    },
    in: { $ifNull: ['$$isoParsed', { $ifNull: ['$$dmyParsed', fallbackField] }] },
  },
});

const aggregateMetrics = (rows) => {
  let rev = 0;
  let exp = 0;
  let ord = 0;
  for (let i = 0; i < rows.length; i += 1) {
    rev += rows[i].rev;
    exp += rows[i].e;
    ord += rows[i].ord;
  }
  const p = rev - exp;
  return {
    rev: Math.round(rev * 100) / 100,
    e: Math.round(exp * 100) / 100,
    p: Math.round(p * 100) / 100,
    ord,
    mg: rev > 0 ? Math.round((p / rev) * 1000) / 10 : 0,
    aov: ord > 0 ? Math.round((rev / ord) * 100) / 100 : 0,
  };
};

/**
 * @desc    Optimized Profit Analytics endpoint (KPIs, monthly series, breakdowns, filter metadata)
 * @route   GET /api/dashboard/profit-analytics
 * @access  Private
 */
const getProfitAnalytics = async (req, res, next) => {
  try {
    const windowInfo = resolveDateWindow(req.query);
    if (windowInfo.error) {
      return res.status(400).json({ message: windowInfo.error });
    }

    const customerObjectId = parseObjectId(req.query.customerId);
    if (customerObjectId === false) {
      return res.status(400).json({ message: 'Invalid customerId.' });
    }

    const productFilter =
      req.query.product && req.query.product !== 'all'
        ? String(req.query.product).trim().slice(0, MAX_SEARCH_LENGTH)
        : null;

    const expenseTypeFilter =
      req.query.expenseType && req.query.expenseType !== 'all'
        ? String(req.query.expenseType).trim()
        : null;
    if (expenseTypeFilter && !ALLOWED_EXPENSE_TYPES.has(expenseTypeFilter)) {
      return res.status(400).json({ message: 'Invalid expenseType.' });
    }

    const rawSearch = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    if (rawSearch.length > MAX_SEARCH_LENGTH) {
      return res.status(400).json({ message: `Search cannot exceed ${MAX_SEARCH_LENGTH} characters.` });
    }
    const searchRegex = rawSearch ? new RegExp(escapeRegex(rawSearch), 'i') : null;

    const { priorStart, currentStart, currentEnd, periodMonths } = windowInfo;
    const hasRevenueSliceFilter = Boolean(productFilter || customerObjectId || searchRegex);

    const cpMatch = {
      effectiveDate: { $gte: priorStart, $lt: currentEnd },
    };
    const cpFilteredMatch = {
      ...cpMatch,
      ...(productFilter ? { product: productFilter } : {}),
      ...(customerObjectId ? { customerId: customerObjectId } : {}),
      ...(searchRegex
        ? {
            $or: [
              { product: searchRegex },
              { domainUrl: searchRegex },
              { 'customerDetails.name': searchRegex },
            ],
          }
        : {}),
    };

    const expenseMatch = {
      expenseDate: { $gte: priorStart, $lt: currentEnd },
      paymentStatus: { $ne: 'cancelled' },
      ...(expenseTypeFilter ? { expenseType: expenseTypeFilter } : {}),
      ...(searchRegex ? { description: searchRegex } : {}),
    };

    const customerProductPipeline = [
      {
        $addFields: {
          effectiveDate: buildNormalizedOrderDateExpr('$startDate', '$createdAt'),
          lineRevenue: {
            $multiply: [{ $ifNull: ['$price', 0] }, { $ifNull: ['$quantity', 1] }],
          },
        },
      },
      { $match: cpMatch },
      {
        $facet: {
          totalMonthly: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m', date: '$effectiveDate', timezone: 'UTC' } },
                totalRev: { $sum: '$lineRevenue' },
              },
            },
          ],
          filteredMonthly: [
            ...(hasRevenueSliceFilter ? [{ $match: cpFilteredMatch }] : []),
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m', date: '$effectiveDate', timezone: 'UTC' } },
                rev: { $sum: '$lineRevenue' },
                ordersSet: { $addToSet: '$orderId' },
              },
            },
            {
              $project: {
                rev: 1,
                ord: { $size: '$ordersSet' },
              },
            },
          ],
          byProduct: [
            {
              $match: {
                effectiveDate: { $gte: currentStart, $lt: currentEnd },
                ...(customerObjectId ? { customerId: customerObjectId } : {}),
                ...(searchRegex
                  ? {
                      $or: [
                        { product: searchRegex },
                        { domainUrl: searchRegex },
                        { 'customerDetails.name': searchRegex },
                      ],
                    }
                  : {}),
              },
            },
            {
              $group: {
                _id: '$product',
                rev: { $sum: '$lineRevenue' },
                ordersSet: { $addToSet: '$orderId' },
              },
            },
            { $sort: { rev: -1 } },
            { $limit: 25 },
            { $project: { name: '$_id', rev: 1, ord: { $size: '$ordersSet' }, _id: 0 } },
          ],
          byCustomer: [
            {
              $match: {
                effectiveDate: { $gte: currentStart, $lt: currentEnd },
                customerId: { $ne: null },
                ...(productFilter ? { product: productFilter } : {}),
                ...(searchRegex
                  ? {
                      $or: [
                        { product: searchRegex },
                        { domainUrl: searchRegex },
                        { 'customerDetails.name': searchRegex },
                      ],
                    }
                  : {}),
              },
            },
            {
              $group: {
                _id: '$customerId',
                fallbackName: { $first: '$customerDetails.name' },
                rev: { $sum: '$lineRevenue' },
                ordersSet: { $addToSet: '$orderId' },
              },
            },
            { $sort: { rev: -1 } },
            { $limit: 10 },
            {
              $lookup: {
                from: 'customers',
                localField: '_id',
                foreignField: '_id',
                pipeline: [{ $project: { name: 1 } }],
                as: 'customerDoc',
              },
            },
            {
              $project: {
                customerId: '$_id',
                name: {
                  $ifNull: [
                    { $arrayElemAt: ['$customerDoc.name', 0] },
                    { $ifNull: ['$fallbackName', 'Unnamed Customer'] },
                  ],
                },
                rev: 1,
                ord: { $size: '$ordersSet' },
                _id: 0,
              },
            },
          ],
        },
      },
    ];

    const expensePipeline = [
      { $match: expenseMatch },
      {
        $facet: {
          monthly: [
            {
              $group: {
                _id: {
                  period: { $dateToString: { format: '%Y-%m', date: '$expenseDate', timezone: 'UTC' } },
                  type: '$expenseType',
                },
                amountPaise: { $sum: '$amountPaise' },
              },
            },
          ],
          byCategoryCurrent: [
            { $match: { expenseDate: { $gte: currentStart, $lt: currentEnd } } },
            {
              $group: {
                _id: '$expenseType',
                amountPaise: { $sum: '$amountPaise' },
              },
            },
          ],
        },
      },
    ];

    const [cpAggResult, expAggResult, productList, customerList] = await Promise.all([
      CustomerProduct.aggregate(customerProductPipeline).option({
        allowDiskUse: true,
        maxTimeMS: DB_MAX_TIME_MS,
      }),
      Expense.aggregate(expensePipeline).option({
        allowDiskUse: true,
        maxTimeMS: DB_MAX_TIME_MS,
      }),
      Product.find({}).select('name').sort({ name: 1 }).limit(100).lean().maxTimeMS(5000),
      Customer.find({}).select('name').sort({ name: 1 }).limit(100).lean().maxTimeMS(5000),
    ]);

    const cpFacets = cpAggResult[0] || {};
    const expFacets = expAggResult[0] || {};

    const totalRevByMonth = new Map((cpFacets.totalMonthly || []).map((r) => [r._id, r.totalRev]));
    const filteredByMonth = new Map((cpFacets.filteredMonthly || []).map((r) => [r._id, r]));

    const expByMonth = new Map();
    (expFacets.monthly || []).forEach((row) => {
      const monthKey = row._id.period;
      const currentMap = expByMonth.get(monthKey) || new Map();
      currentMap.set(row._id.type, (row.amountPaise || 0) / 100);
      expByMonth.set(monthKey, currentMap);
    });

    const currentSlots = buildMonthSlots(currentStart, periodMonths);
    const priorSlots = buildMonthSlots(priorStart, periodMonths);

    const buildSeriesForSlots = (slots) =>
      slots.map(({ key, label }) => {
        const revRow = filteredByMonth.get(key) || { rev: 0, ord: 0 };
        const totalMonthRev = totalRevByMonth.get(key) || 0;
        const share = hasRevenueSliceFilter
          ? totalMonthRev > 0
            ? revRow.rev / totalMonthRev
            : 0
          : 1;

        const monthExpMap = expByMonth.get(key) || new Map();
        const byType = {};
        let monthExpTotal = 0;

        ALLOWED_EXPENSE_TYPES.forEach((type) => {
          const allocated = (monthExpMap.get(type) || 0) * share;
          byType[type] = Math.round(allocated * 100) / 100;
          monthExpTotal += allocated;
        });

        return {
          period: key,
          month: label,
          ord: revRow.ord || 0,
          rev: Math.round(revRow.rev * 100) / 100,
          e: Math.round(monthExpTotal * 100) / 100,
          p: Math.round((revRow.rev - monthExpTotal) * 100) / 100,
          exByType: byType,
        };
      });

    const currentSeries = buildSeriesForSlots(currentSlots);
    const priorSeries = buildSeriesForSlots(priorSlots);

    const currentAgg = aggregateMetrics(currentSeries);
    const priorAgg = aggregateMetrics(priorSeries);

    const totalCurrentPeriodRev = currentSlots.reduce(
      (sum, slot) => sum + (totalRevByMonth.get(slot.key) || 0),
      0
    );
    const totalCurrentExpenses = currentSeries.reduce((sum, row) => sum + row.e, 0);

    const byProduct = (cpFacets.byProduct || []).map((item) => {
      const allocatedExp = totalCurrentPeriodRev > 0
        ? (totalCurrentExpenses * item.rev) / totalCurrentPeriodRev
        : 0;
      return {
        name: item.name,
        rev: Math.round(item.rev * 100) / 100,
        e: Math.round(allocatedExp * 100) / 100,
        p: Math.round((item.rev - allocatedExp) * 100) / 100,
        ord: item.ord,
      };
    });

    const byCustomer = (cpFacets.byCustomer || []).map((item) => {
      const allocatedExp = totalCurrentPeriodRev > 0
        ? (totalCurrentExpenses * item.rev) / totalCurrentPeriodRev
        : 0;
      return {
        customerId: String(item.customerId),
        name: item.name,
        rev: Math.round(item.rev * 100) / 100,
        e: Math.round(allocatedExp * 100) / 100,
        p: Math.round((item.rev - allocatedExp) * 100) / 100,
        ord: item.ord,
      };
    });

    const expenseCategoryTotals = Array.from(ALLOWED_EXPENSE_TYPES).map((type) => {
      const amount = currentSeries.reduce((sum, row) => sum + (row.exByType[type] || 0), 0);
      return {
        type,
        label: EXPENSE_LABELS[type] || type,
        amount: Math.round(amount * 100) / 100,
      };
    });

    return res.status(200).json({
      range: {
        startDate: currentStart.toISOString().slice(0, 10),
        endDate: new Date(currentEnd.getTime() - 1).toISOString().slice(0, 10),
        periodMonths,
      },
      kpis: {
        current: currentAgg,
        prior: priorAgg,
      },
      series: currentSeries,
      expenseBreakdown: expenseCategoryTotals,
      byProduct,
      byCustomer,
      filterOptions: {
        products: productList.map((p) => p.name),
        customers: customerList.map((c) => ({ id: String(c._id), name: c.name })),
        expenseTypes: Array.from(ALLOWED_EXPENSE_TYPES).map((type) => ({
          value: type,
          label: EXPENSE_LABELS[type] || type,
        })),
      },
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * @desc    Paginated, searchable, filterable detail list for Profit Analytics (orders or expenses)
 * @route   GET /api/dashboard/profit-analytics/details
 * @access  Private
 */
const getProfitAnalyticsDetails = async (req, res, next) => {
  try {
    const windowInfo = resolveDateWindow(req.query);
    if (windowInfo.error) {
      return res.status(400).json({ message: windowInfo.error });
    }

    const limit = parsePaginationLimit(req.query.limit);
    if (!limit) {
      return res.status(400).json({ message: `Limit must be between 1 and ${MAX_LIMIT}.` });
    }

    const cursor = parseObjectId(req.query.cursor);
    if (cursor === false) {
      return res.status(400).json({ message: 'Invalid cursor ID.' });
    }

    const page = req.query.page !== undefined ? Number(req.query.page) : 1;
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000) {
      return res.status(400).json({ message: 'Page must be between 1 and 1000.' });
    }

    const type = req.query.type === 'expenses' ? 'expenses' : 'orders';
    const rawSearch = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    if (rawSearch.length > MAX_SEARCH_LENGTH) {
      return res.status(400).json({ message: `Search cannot exceed ${MAX_SEARCH_LENGTH} characters.` });
    }
    const searchRegex = rawSearch ? new RegExp(escapeRegex(rawSearch), 'i') : null;
    const { currentStart, currentEnd } = windowInfo;

    if (type === 'expenses') {
      const expenseTypeFilter =
        req.query.expenseType && req.query.expenseType !== 'all'
          ? String(req.query.expenseType).trim()
          : null;
      if (expenseTypeFilter && !ALLOWED_EXPENSE_TYPES.has(expenseTypeFilter)) {
        return res.status(400).json({ message: 'Invalid expenseType.' });
      }

      const filter = {
        expenseDate: { $gte: currentStart, $lt: currentEnd },
        paymentStatus: { $ne: 'cancelled' },
        ...(expenseTypeFilter ? { expenseType: expenseTypeFilter } : {}),
        ...(searchRegex ? { description: searchRegex } : {}),
        ...(cursor ? { _id: { $lt: cursor } } : {}),
      };

      const skip = cursor ? 0 : (page - 1) * limit;
      const rows = await Expense.find(filter)
        .select('description expenseType amountPaise expenseDate paymentStatus')
        .sort({ expenseDate: -1, _id: -1 })
        .skip(skip)
        .limit(limit + 1)
        .lean()
        .maxTimeMS(DB_MAX_TIME_MS);

      const hasMore = rows.length > limit;
      const items = (hasMore ? rows.slice(0, limit) : rows).map((row) => ({
        id: String(row._id),
        description: row.description,
        expenseType: row.expenseType,
        label: EXPENSE_LABELS[row.expenseType] || row.expenseType,
        amount: row.amountPaise / 100,
        expenseDate: row.expenseDate,
        paymentStatus: row.paymentStatus,
      }));

      return res.status(200).json({
        type: 'expenses',
        data: items,
        limit,
        page: cursor ? null : page,
        hasMore,
        nextCursor: hasMore ? items[items.length - 1].id : null,
      });
    }

    const customerObjectId = parseObjectId(req.query.customerId);
    if (customerObjectId === false) {
      return res.status(400).json({ message: 'Invalid customerId.' });
    }
    const productFilter =
      req.query.product && req.query.product !== 'all'
        ? String(req.query.product).trim().slice(0, MAX_SEARCH_LENGTH)
        : null;

    const orderFilter = {
      createdAt: { $gte: currentStart, $lt: currentEnd },
      ...(customerObjectId ? { customerId: customerObjectId } : {}),
      ...(cursor ? { _id: { $lt: cursor } } : {}),
      ...(searchRegex
        ? {
            $or: [
              { domainUrl: searchRegex },
              { 'customerDetails.name': searchRegex },
            ],
          }
        : {}),
    };

    if (productFilter) {
      const matchingOrderIds = await CustomerProduct.distinct('orderId', {
        product: productFilter,
        createdAt: { $gte: currentStart, $lt: currentEnd },
        ...(customerObjectId ? { customerId: customerObjectId } : {}),
      }).maxTimeMS(DB_MAX_TIME_MS);
      orderFilter._id = cursor
        ? { $lt: cursor, $in: matchingOrderIds }
        : { $in: matchingOrderIds };
    }

    const skip = cursor ? 0 : (page - 1) * limit;
    const rows = await Order.find(orderFilter)
      .select('customerId customerDetails.name orderDate domainUrl totalPrice paymentStatus createdAt')
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit + 1)
      .lean()
      .maxTimeMS(DB_MAX_TIME_MS);

    const hasMore = rows.length > limit;
    const items = (hasMore ? rows.slice(0, limit) : rows).map((row) => ({
      id: String(row._id),
      customerId: row.customerId ? String(row.customerId) : null,
      customerName: row.customerDetails?.name || 'Customer',
      orderDate: row.orderDate,
      domainUrl: row.domainUrl || '',
      totalPrice: row.totalPrice || 0,
      paymentStatus: row.paymentStatus,
    }));

    return res.status(200).json({
      type: 'orders',
      data: items,
      limit,
      page: cursor ? null : page,
      hasMore,
      nextCursor: hasMore ? items[items.length - 1].id : null,
    });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  getProfitAnalytics,
  getProfitAnalyticsDetails,
};
