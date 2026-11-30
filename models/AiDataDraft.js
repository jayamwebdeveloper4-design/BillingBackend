const mongoose = require('mongoose');

const countsSchema = new mongoose.Schema(
  {
    customers: { type: Number, default: 0 },
    products: { type: Number, default: 0 },
    orders: { type: Number, default: 0 },
    customerProducts: { type: Number, default: 0 },
    expenses: { type: Number, default: 0 },
  },
  { _id: false }
);

const aiDataDraftSchema = new mongoose.Schema(
  {
    fileName: { type: String, required: true, trim: true },
    fileSize: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['processing', 'ready', 'failed', 'committed'],
      default: 'processing',
    },
    data: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    counts: { type: countsSchema, default: () => ({}) },
    summary: { type: mongoose.Schema.Types.Mixed, default: null },
    error: { type: String, default: '' },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      required: true,
    },
    committedAt: { type: Date, default: null },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  },
  {
    timestamps: true,
    minimize: false,
  }
);

// Fast per-admin listing sorted by newest first
aiDataDraftSchema.index({ createdBy: 1, createdAt: -1 });
// Automatic TTL cleanup after 24 hours
aiDataDraftSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const AiDataDraft =
  mongoose.models.AiDataDraft || mongoose.model('AiDataDraft', aiDataDraftSchema);

module.exports = AiDataDraft;

