const express = require('express');
const router = express.Router();
const {
  getProfitAnalytics,
  getProfitAnalyticsDetails,
} = require('../controllers/Dashboard/DashBordConterller');
const { protect } = require('../middleware/authMiddleware');

router.get('/profit-analytics', protect, getProfitAnalytics);
router.get('/profit-analytics/details', protect, getProfitAnalyticsDetails);

module.exports = router;
