const appHubChatService = require('../services/appHubChat.service');

class AppHubChatController {
  /**
   * GET /api/v1/vietlist/app-hub/chat
   * Returns conversation history for the authenticated business owner.
   */
  async getConversation(req, res) {
    try {
      const vietlistUserId = req.vietlistUser.userId;

      const data = await appHubChatService.getConversation(vietlistUserId);

      res.status(200).json({ success: true, data });
    } catch (error) {
      console.error('Error in AppHubChatController.getConversation:', error);
      const status = error.statusCode || 500;
      res.status(status).json({
        success: false,
        error: error.message || 'Failed to load conversation',
        code: 'APP_HUB_CHAT_FETCH_FAILED'
      });
    }
  }

  /**
   * POST /api/v1/vietlist/app-hub/chat
   * Sends a message from the owner, returns Naily's reply.
   */
  async sendMessage(req, res) {
    try {
      const vietlistUserId = req.vietlistUser.userId;
      const { message } = req.body;

      if (!message || typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({
          success: false,
          error: 'message is required',
          code: 'MESSAGE_REQUIRED'
        });
      }

      const data = await appHubChatService.sendMessage(vietlistUserId, message.trim());

      res.status(200).json({ success: true, data });
    } catch (error) {
      console.error('Error in AppHubChatController.sendMessage:', error);
      const status = error.statusCode || 500;
      res.status(status).json({
        success: false,
        error: error.message || 'Failed to send message',
        code: 'APP_HUB_CHAT_SEND_FAILED'
      });
    }
  }
}

module.exports = new AppHubChatController();
