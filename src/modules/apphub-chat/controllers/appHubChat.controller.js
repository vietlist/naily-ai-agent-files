const prisma = require('../../../config/database');
const chatEngine = require('../services/appHubChatEngine.service');
const { uploadToS3 } = require('../../../utils/fileUpload');

async function sendMessage(req, res) {
  try {
    const userId = req.vietlistUser?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const { message } = req.body;
    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ success: false, error: 'message is required' });
    }

    // Handle optional file attachment (logo, registration certificate)
    let fileData = null;
    if (req.file) {
      const businessId = await _resolveBusinessId(userId);
      const fileType = req.file.mimetype.startsWith('image/') ? 'logo' : 'business_license';
      const uploaded = await uploadToS3(req.file, businessId || 0, fileType);
      fileData = { url: uploaded.url, key: uploaded.key, type: fileType };
    }

    const businessId = await _resolveBusinessId(userId);
    const result = await chatEngine.processMessage(userId, businessId, message.trim(), fileData);
    return res.json(result);
  } catch (err) {
    console.error('[AppHub:Controller] sendMessage error:', err);
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
}

async function getConversation(req, res) {
  try {
    const userId = req.vietlistUser?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const businessId = await _resolveBusinessId(userId);
    const data = await chatEngine.getConversation(userId, businessId);
    return res.json({ success: true, data });
  } catch (err) {
    console.error('[AppHub:Controller] getConversation error:', err);
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
}

async function resetConversation(req, res) {
  try {
    const userId = req.vietlistUser?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    await chatEngine.resetSession(userId);
    return res.json({ success: true, message: 'Conversation reset' });
  } catch (err) {
    console.error('[AppHub:Controller] resetConversation error:', err);
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
}

async function _resolveBusinessId(userId) {
  try {
    const biz = await prisma.new_business.findFirst({
      where: { user_id: Number(userId) },
      select: { id: true },
      orderBy: { created_at: 'desc' },
    });
    return biz?.id || null;
  } catch {
    return null;
  }
}

module.exports = { sendMessage, getConversation, resetConversation };
