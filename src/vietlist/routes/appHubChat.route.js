const express = require('express');
const appHubChatController = require('../controllers/appHubChat.controller');
const {
  vietlistAuthenticate,
  vietlistStatusCheck
} = require('../middleware/vietlist-auth.middleware');

const router = express.Router();

/**
 * @swagger
 * /api/v1/vietlist/app-hub/chat:
 *   get:
 *     summary: Get conversation history (App HUB)
 *     description: >
 *       Returns the full SMS + App HUB message history for the authenticated
 *       business owner. Syncs from AI-CRM on first load and when data is stale.
 *     tags: [VietList - App HUB Chat]
 *     security:
 *       - VietListBearerAuth: []
 *     responses:
 *       200:
 *         description: Conversation loaded
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     conversationId:
 *                       type: string
 *                     phone:
 *                       type: string
 *                     name:
 *                       type: string
 *                     language:
 *                       type: string
 *                       example: "en"
 *                     status:
 *                       type: string
 *                       example: "experience_accepted"
 *                     businessId:
 *                       type: integer
 *                     vietlistUserId:
 *                       type: integer
 *                     salonProfile:
 *                       type: object
 *                     messages:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           role:
 *                             type: string
 *                             enum: [assistant, user, system]
 *                           content:
 *                             type: string
 *                           channel:
 *                             type: string
 *                             enum: [sms, app_hub, system]
 *                           at:
 *                             type: string
 *                             format: date-time
 *       401:
 *         description: Auth required
 *       404:
 *         description: No conversation found
 */
router.get('/chat', vietlistAuthenticate, vietlistStatusCheck, appHubChatController.getConversation);

/**
 * @swagger
 * /api/v1/vietlist/app-hub/chat:
 *   post:
 *     summary: Send a message (App HUB)
 *     description: >
 *       Sends a message from the business owner. AI-CRM generates Naily's
 *       reply. Both messages are stored locally and the reply is returned.
 *     tags: [VietList - App HUB Chat]
 *     security:
 *       - VietListBearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - message
 *             properties:
 *               message:
 *                 type: string
 *                 description: Owner's message text
 *                 example: "What should I do next?"
 *     responses:
 *       200:
 *         description: Reply from Naily
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     conversationId:
 *                       type: string
 *                     reply:
 *                       type: string
 *                       example: "The main thing right now is connecting your Google Business Profile."
 *                     replyAt:
 *                       type: string
 *                       format: date-time
 *       400:
 *         description: Missing message
 *       401:
 *         description: Auth required
 *       404:
 *         description: No conversation found
 */
router.post('/chat', vietlistAuthenticate, vietlistStatusCheck, appHubChatController.sendMessage);

module.exports = router;
