const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { protect } = require('../middleware/authMiddleware');
const {
  exportFullDatabase,
  importFullDatabase,
  listServerBackups,
  resolveBackupFile,
  getTimestampString,
  BACKUP_DIR
} = require('../DB_Backup/BackupAndReStore');

if (!fs.existsSync(BACKUP_DIR)) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

// Disk storage avoids buffering up to 50MB uploads in Node.js heap RAM
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, BACKUP_DIR),
    filename: (_req, _file, cb) => {
      cb(null, `.tmp_upload_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.json`);
    }
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/json' || file.originalname.endsWith('.json')) {
      cb(null, true);
    } else {
      cb(new Error('Only .json backup files are allowed!'), false);
    }
  }
});

const safeUnlink = async (filePath) => {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('Temp backup cleanup failed:', err.message);
    }
  }
};

/**
 * Shared Helper: Safely parses JSON from an uploaded Multer temp file on disk
 */
const parseUploadedJsonFile = async (req) => {
  if (!req.file || !req.file.path) {
    const error = new Error('Please upload a valid .json backup file.');
    error.status = 400;
    throw error;
  }
  try {
    const raw = await fs.promises.readFile(req.file.path, 'utf-8');
    return JSON.parse(raw);
  } catch (parseErr) {
    const error = new Error('Invalid JSON file format. Could not parse file.');
    error.status = 400;
    throw error;
  }
};

/**
 * @route   GET /api/backup/download
 * @desc    Export and stream full database backup directly from disk
 * @access  Private (Admin)
 */
router.get('/download', protect, async (req, res) => {
  try {
    const backupResult = await exportFullDatabase();
    const cleanFilename = `JayamBilling_Backup_${getTimestampString()}.json`;

    res.setHeader('Content-Type', 'application/json');
    return res.download(backupResult.filepath, cleanFilename);
  } catch (error) {
    console.error('Error downloading database backup:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to generate database backup',
      error: error.message
    });
  }
});

/**
 * @route   POST /api/backup/create
 * @desc    Generate a fresh backup snapshot in the server backup folder
 * @access  Private (Admin)
 */
router.post('/create', protect, async (req, res) => {
  try {
    const result = await exportFullDatabase();
    return res.status(201).json({
      success: true,
      message: 'Database backup created successfully',
      filename: result.filename,
      fileSize: result.fileSizeFormatted,
      exportedAt: result.exportedAt,
      stats: result.stats
    });
  } catch (error) {
    console.error('Error creating database backup:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to create backup',
      error: error.message
    });
  }
});

/**
 * @route   GET /api/backup/list
 * @desc    List all server-stored backup files
 * @access  Private (Admin)
 */
router.get('/list', protect, async (req, res) => {
  try {
    const backups = listServerBackups();
    return res.status(200).json({
      success: true,
      count: backups.length,
      backups
    });
  } catch (error) {
    console.error('Error listing backups:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to list backups',
      error: error.message
    });
  }
});

/**
 * @route   POST /api/backup/restore-upload
 * @desc    Upload an external .json backup file and restore database
 * @access  Private (Admin)
 */
router.post('/restore-upload', protect, upload.single('backupFile'), async (req, res) => {
  try {
    const parsedData = await parseUploadedJsonFile(req);
    const restoreResult = await importFullDatabase(parsedData);

    return res.status(200).json({
      success: true,
      message: 'Database restored successfully from uploaded file',
      restoredCounts: restoreResult.restoredCounts
    });
  } catch (error) {
    console.error('Error restoring database from upload:', error);
    return res.status(error.status || 500).json({
      success: false,
      message: error.message || 'Restoration failed'
    });
  } finally {
    await safeUnlink(req.file?.path);
  }
});

/**
 * @route   POST /api/backup/restore-file
 * @desc    Restore database from an existing file on the server
 * @access  Private (Admin)
 */
router.post('/restore-file', protect, async (req, res) => {
  try {
    const { filename } = req.body;
    if (!filename) {
      return res.status(400).json({
        success: false,
        message: 'Filename is required'
      });
    }

    const fileInfo = resolveBackupFile(filename);
    if (!fileInfo || !fileInfo.exists) {
      return res.status(404).json({
        success: false,
        message: `Backup file "${fileInfo?.safeFilename || filename}" not found on server`
      });
    }

    const rawData = fs.readFileSync(fileInfo.targetPath, 'utf-8');
    const parsedData = JSON.parse(rawData);

    const restoreResult = await importFullDatabase(parsedData);
    return res.status(200).json({
      success: true,
      message: `Database restored successfully from ${fileInfo.safeFilename}`,
      restoredCounts: restoreResult.restoredCounts
    });
  } catch (error) {
    console.error('Error restoring database from file:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Restoration failed'
    });
  }
});

/**
 * @route   GET /api/backup/download-file/:filename
 * @desc    Download a specific backup file from the server
 * @access  Private (Admin)
 */
router.get('/download-file/:filename', protect, async (req, res) => {
  try {
    const fileInfo = resolveBackupFile(req.params.filename);
    if (!fileInfo || !fileInfo.exists) {
      return res.status(404).json({
        success: false,
        message: `Backup file "${fileInfo?.safeFilename || req.params.filename}" not found on server`
      });
    }

    return res.download(fileInfo.targetPath, fileInfo.safeFilename);
  } catch (error) {
    console.error('Error downloading server backup file:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to download file',
      error: error.message
    });
  }
});

/**
 * @route   POST /api/backup/upload
 * @desc    Upload an external backup file and save it into the server backup folder
 * @access  Private (Admin)
 */
router.post('/upload', protect, upload.single('backupFile'), async (req, res) => {
  let movedToTarget = false;
  try {
    await parseUploadedJsonFile(req);

    // Generate safe unique filename for storage
    const originalName = req.file.originalname.replace(/[^a-zA-Z0-9_.-]/g, '_');
    const safeFilename = `uploaded_${getTimestampString()}_${originalName}`;
    const fileInfo = resolveBackupFile(safeFilename);

    // Move validated temp file directly without re-serializing in heap
    await fs.promises.rename(req.file.path, fileInfo.targetPath);
    movedToTarget = true;

    return res.status(201).json({
      success: true,
      message: 'Backup file uploaded and saved to server successfully',
      filename: safeFilename
    });
  } catch (error) {
    console.error('Error uploading backup file to server:', error);
    return res.status(error.status || 500).json({
      success: false,
      message: error.message || 'Upload failed'
    });
  } finally {
    if (!movedToTarget) {
      await safeUnlink(req.file?.path);
    }
  }
});

/**
 * @route   DELETE /api/backup/delete-file/:filename
 * @desc    Delete a specific backup file from the server
 * @access  Private (Admin)
 */
router.delete('/delete-file/:filename', protect, async (req, res) => {
  try {
    const fileInfo = resolveBackupFile(req.params.filename);
    if (!fileInfo || !fileInfo.exists) {
      return res.status(404).json({
        success: false,
        message: `Backup file "${fileInfo?.safeFilename || req.params.filename}" not found on server`
      });
    }

    fs.unlinkSync(fileInfo.targetPath);
    return res.status(200).json({
      success: true,
      message: `Backup file "${fileInfo.safeFilename}" deleted successfully`
    });
  } catch (error) {
    console.error('Error deleting server backup file:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Delete failed'
    });
  }
});

module.exports = router;
