const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const mongoose = require('mongoose');

const { protect } = require('../middleware/authMiddleware');
const AiDataDraft = require('../models/AiDataDraft');
const { analyzeFileToJson } = require('./Setting');
const { appendToDatabase, annotateDraftWithDbStatus } = require('./DataAdd');

const router = express.Router();

const ALLOWED_EXTENSIONS = new Set(['.xlsx', '.xls', '.csv', '.pdf', '.json']);
const ALLOWED_DATA_KEYS = ['customers', 'products', 'orders', 'customerProducts', 'expenses'];
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const activeJobs = new Map(); // draftId -> AbortController

if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

// Disk storage avoids buffering large uploads in Node.js heap RAM
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const unique = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
    cb(null, unique);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ALLOWED_EXTENSIONS.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file type. Allowed: .xlsx, .xls, .csv, .pdf, .json'));
    }
  },
});

function computeCounts(data = {}) {
  return {
    customers: Array.isArray(data.customers) ? data.customers.length : 0,
    products: Array.isArray(data.products) ? data.products.length : 0,
    orders: Array.isArray(data.orders) ? data.orders.length : 0,
    customerProducts: Array.isArray(data.customerProducts) ? data.customerProducts.length : 0,
    expenses: Array.isArray(data.expenses) ? data.expenses.length : 0,
  };
}

async function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error('Temp upload cleanup failed:', err.message);
    }
  }
}

async function processFileInBackground(draftId, filePath) {
  const key = String(draftId);
  const controller = new AbortController();
  activeJobs.set(key, controller);

  try {
    const extracted = await analyzeFileToJson(filePath, { signal: controller.signal });
    if (controller.signal.aborted) return;

    const normalized = {};
    for (const k of ALLOWED_DATA_KEYS) {
      if (Array.isArray(extracted?.[k])) {
        normalized[k] = extracted[k];
      }
    }

    await AiDataDraft.findByIdAndUpdate(draftId, {
      $set: {
        status: 'ready',
        data: normalized,
        counts: computeCounts(normalized),
        error: '',
      },
    });
  } catch (err) {
    if (controller.signal.aborted || err?.name === 'AbortError' || err?.isAborted) {
      console.log(`AI analysis cancelled for draft ${draftId}`);
      return;
    }
    console.error(`AI analysis failed for draft ${draftId}:`, err);
    await AiDataDraft.findByIdAndUpdate(draftId, {
      $set: {
        status: 'failed',
        error: err.message || 'AI analysis failed',
      },
    });
  } finally {
    activeJobs.delete(key);
    await safeUnlink(filePath);
  }
}

router.use(protect);

/**
 * @route   POST /api/ai-data/analyze
 * @desc    Upload a file, queue AI extraction into temp draft, return 202 with draftId
 */
router.post('/analyze', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: 'Please upload a file (.xlsx, .xls, .csv, .pdf, .json).' });
  }

  try {
    const draft = await AiDataDraft.create({
      fileName: req.file.originalname,
      fileSize: req.file.size,
      status: 'processing',
      createdBy: req.admin._id,
    });

    setImmediate(() => {
      processFileInBackground(draft._id, req.file.path);
    });

    return res.status(202).json({
      message: 'File accepted for AI analysis.',
      draftId: draft._id,
      status: draft.status,
      fileName: draft.fileName,
    });
  } catch (err) {
    await safeUnlink(req.file.path);
    console.error('Error creating AI draft:', err);
    return res.status(500).json({ message: 'Failed to start AI analysis.' });
  }
});

/**
 * @route   GET /api/ai-data/drafts
 * @desc    List recent drafts for the current admin (excludes heavy data payload)
 */
router.get('/drafts', async (req, res) => {
  try {
    const drafts = await AiDataDraft.find({ createdBy: req.admin._id })
      .select('-data')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    return res.status(200).json({ drafts });
  } catch (err) {
    console.error('Error listing AI drafts:', err);
    return res.status(500).json({ message: 'Failed to list drafts.' });
  }
});

/**
 * @route   GET /api/ai-data/draft/:id
 * @desc    Get temp stored data & status for review/editing
 */
router.get('/draft/:id', async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ message: 'Invalid draft ID.' });
  }

  try {
    const draft = await AiDataDraft.findOne({
      _id: req.params.id,
      createdBy: req.admin._id,
    }).lean();

    if (!draft) {
      return res.status(404).json({ message: 'Draft not found.' });
    }

    const dbStatus =
      draft.status === 'ready' ? await annotateDraftWithDbStatus(draft.data || {}) : null;

    return res.status(200).json({ draft, dbStatus });
  } catch (err) {
    console.error('Error fetching AI draft:', err);
    return res.status(500).json({ message: 'Failed to fetch draft.' });
  }
});

/**
 * @route   PUT /api/ai-data/draft/:id
 * @desc    Modify temp stored data before confirmation
 */
router.put('/draft/:id', async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ message: 'Invalid draft ID.' });
  }

  try {
    const draft = await AiDataDraft.findOne({
      _id: req.params.id,
      createdBy: req.admin._id,
    });

    if (!draft) {
      return res.status(404).json({ message: 'Draft not found.' });
    }
    if (draft.status === 'committed') {
      return res.status(409).json({ message: 'Draft has already been committed to the database.' });
    }
    if (draft.status === 'processing') {
      return res.status(409).json({ message: 'Draft is still processing. Please wait until ready.' });
    }

    const incoming = req.body?.data && typeof req.body.data === 'object' ? req.body.data : req.body;
    if (!incoming || typeof incoming !== 'object') {
      return res.status(400).json({ message: 'Invalid update payload.' });
    }

    const nextData = req.body?.data ? {} : { ...(draft.data || {}) };
    let hasAllowedKey = false;

    for (const key of ALLOWED_DATA_KEYS) {
      if (key in incoming) {
        if (!Array.isArray(incoming[key])) {
          return res.status(400).json({ message: `"${key}" must be an array.` });
        }
        nextData[key] = incoming[key];
        hasAllowedKey = true;
      }
    }

    if (!hasAllowedKey && !req.body?.data) {
      return res.status(400).json({
        message: `Provide at least one valid section: ${ALLOWED_DATA_KEYS.join(', ')}`,
      });
    }

    draft.data = nextData;
    draft.counts = computeCounts(nextData);
    draft.status = 'ready';
    draft.markModified('data');
    await draft.save();

    const dbStatus = await annotateDraftWithDbStatus(nextData);

    return res.status(200).json({
      message: 'Draft updated successfully.',
      draft,
      dbStatus,
    });
  } catch (err) {
    console.error('Error updating AI draft:', err);
    return res.status(500).json({ message: 'Failed to update draft.' });
  }
});

/**
 * @route   POST /api/ai-data/draft/:id/confirm
 * @desc    Confirm temp data and transform/save into main MongoDB collections
 */
router.post('/draft/:id/confirm', async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ message: 'Invalid draft ID.' });
  }

  try {
    const draft = await AiDataDraft.findOne({
      _id: req.params.id,
      createdBy: req.admin._id,
    });

    if (!draft) {
      return res.status(404).json({ message: 'Draft not found.' });
    }
    if (draft.status === 'committed') {
      return res.status(409).json({
        message: 'Draft has already been committed.',
        summary: draft.summary,
      });
    }
    if (draft.status !== 'ready') {
      return res.status(400).json({
        message: `Draft cannot be committed while status is "${draft.status}".`,
      });
    }

    const summary = await appendToDatabase(draft.data || {});

    draft.status = 'committed';
    draft.summary = summary;
    draft.committedAt = new Date();
    // Free temporary payload memory after successful DB commit
    draft.data = {};
    draft.markModified('data');
    await draft.save();

    return res.status(200).json({
      message: 'Temp data confirmed and saved to database.',
      draftId: draft._id,
      summary,
    });
  } catch (err) {
    console.error('Error confirming AI draft:', err);
    return res.status(500).json({ message: 'Failed to commit draft to database.' });
  }
});

/**
 * @route   DELETE /api/ai-data/draft/:id
 * @desc    Discard a temporary draft and abort any running AI analysis
 */
router.delete('/draft/:id', async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ message: 'Invalid draft ID.' });
  }

  try {
    const jobController = activeJobs.get(req.params.id);
    if (jobController) {
      jobController.abort();
      activeJobs.delete(req.params.id);
    }

    const deleted = await AiDataDraft.findOneAndDelete({
      _id: req.params.id,
      createdBy: req.admin._id,
    });

    if (!deleted) {
      return res.status(404).json({ message: 'Draft not found.' });
    }

    return res.status(200).json({ message: 'Draft discarded and AI analysis stopped.' });
  } catch (err) {
    console.error('Error deleting AI draft:', err);
    return res.status(500).json({ message: 'Failed to delete draft.' });
  }
});

// Handle Multer upload errors cleanly
router.use((err, _req, res, next) => {
  if (err instanceof multer.MulterError || err) {
    return res.status(400).json({ message: err.message || 'File upload error.' });
  }
  return next();
});

module.exports = router;

