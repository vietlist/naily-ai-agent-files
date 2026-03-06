const express = require('express');
const multer = require('multer');
const router = express.Router();
const controller = require('../controllers/appHubChat.controller');
const {
  vietlistAuthenticate,
  vietlistStatusCheck,
} = require('../../../vietlist/middleware/vietlist-auth.middleware');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'];
    cb(null, allowed.includes(file.mimetype));
  },
});

// POST /message — Send a message to Naily (supports optional file attachment)
router.post('/message', vietlistAuthenticate, vietlistStatusCheck, upload.single('file'), controller.sendMessage);

// GET /conversation — Get conversation history + state
router.get('/conversation', vietlistAuthenticate, vietlistStatusCheck, controller.getConversation);

// DELETE /conversation — Reset the conversation
router.delete('/conversation', vietlistAuthenticate, vietlistStatusCheck, controller.resetConversation);

module.exports = router;
