const express = require('express');
const businessChatController = require('../controllers/businessChat.controller');

const router = express.Router();

/**
 * @swagger
 * components:
 *   schemas:
 *     ChatMessage:
 *       type: object
 *       required:
 *         - message
 *       properties:
 *         message:
 *           type: string
 *           description: User message to send
 *           example: "What services do you offer?"
 *           maxLength: 1000
 *         sessionId:
 *           type: string
 *           description: Chat session ID (optional, will be generated if not provided)
 *           example: "chat_1642234567890_abc123def"
 *         phoneNumber:
 *           type: string
 *           description: Optional customer phone number for booking lookup (10 digits, no +1)
 *           example: "5551234567"
 *     
 *     ChatResponse:
 *       type: object
 *       properties:
 *         success:
 *           type: boolean
 *           example: true
 *         data:
 *           type: object
 *           properties:
 *             sessionId:
 *               type: string
 *               example: "chat_1642234567890_abc123def"
 *             response:
 *               type: string
 *               example: "We offer a variety of nail services including manicures, pedicures, and nail art. Our most popular services are..."
 *             queryType:
 *               type: string
 *               example: "services"
 *               enum: [booking, services, promotions, combos, business_info, reviews, general]
 *             businessInfo:
 *               type: object
 *               properties:
 *                 name:
 *                   type: string
 *                   example: "Bella Nails & Spa"
 *                 category:
 *                   type: string
 *                   example: "Nail Salon"
 *             conversationTurn:
 *               type: integer
 *               example: 1
 *             maxTurns:
 *               type: integer
 *               example: 5
 *             suggestions:
 *               type: array
 *               items:
 *                 type: string
 *               example: ["What's your most popular service?", "Do you have any combo packages?", "What are your current promotions?"]
 *     
 *     SessionInfo:
 *       type: object
 *       properties:
 *         sessionId:
 *           type: string
 *           example: "chat_1642234567890_abc123def"
 *         messageCount:
 *           type: integer
 *           example: 6
 *         turnCount:
 *           type: integer
 *           example: 3
 *         maxTurns:
 *           type: integer
 *           example: 5
 *         hasReachedLimit:
 *           type: boolean
 *           example: false
 *         summary:
 *           type: string
 *           example: "Customer interested in nail services and pricing"
 *         lastActivity:
 *           type: string
 *           format: date-time
 *         createdAt:
 *           type: string
 *           format: date-time
 *     
 *     BusinessContext:
 *       type: object
 *       properties:
 *         business:
 *           type: object
 *           properties:
 *             id:
 *               type: integer
 *               example: 27
 *             name:
 *               type: string
 *               example: "Bella Nails & Spa"
 *             category:
 *               type: string
 *               example: "Nail Salon"
 *             address:
 *               type: string
 *               example: "123 Main St, Tampa, FL"
 *             phone:
 *               type: string
 *               example: "8138881234"
 *         stats:
 *           type: object
 *           properties:
 *             totalServices:
 *               type: integer
 *               example: 15
 *             totalCombos:
 *               type: integer
 *               example: 3
 *             totalCoupons:
 *               type: integer
 *               example: 2
 *             avgRating:
 *               type: number
 *               example: 4.8
 *         availability:
 *           type: object
 *           properties:
 *             techniciansCount:
 *               type: integer
 *               example: 4
 *             sampleSlots:
 *               type: array
 *               items:
 *                 type: string
 *               example: ["Today 9:00 AM", "Today 2:00 PM", "Tomorrow 10:00 AM"]
 *         loadedAt:
 *           type: string
 *           format: date-time
 */

/**
 * @swagger
 * /api/v1/user/businesses/{businessId}/chat/start:
 *   post:
 *     summary: Start a new chat session
 *     description: Initialize a new chat session for a business (non-authenticated)
 *     tags: [Business Chat]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID
 *         example: 27
 *     responses:
 *       200:
 *         description: New chat session started successfully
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
 *                     sessionId:
 *                       type: string
 *                       example: "chat_1642234567890_abc123def"
 *                     businessInfo:
 *                       type: object
 *                       properties:
 *                         id:
 *                           type: integer
 *                           example: 27
 *                         name:
 *                           type: string
 *                           example: "Bella Nails & Spa"
 *                         category:
 *                           type: string
 *                           example: "Nail Salon"
 *                     message:
 *                       type: string
 *                       example: "Hello! I'm here to help you with Bella Nails & Spa. What can I assist you with today?"
 *                     suggestions:
 *                       type: array
 *                       items:
 *                         type: string
 *                       example: ["What services do you offer?", "Do you have any current deals?", "How can I book an appointment?", "What are your hours?"]
 *       404:
 *         description: Business not found
 *       400:
 *         description: Business is not active
 *       500:
 *         description: Internal server error
 */
router.post('/businesses/:businessId/chat/start', businessChatController.startNewSession);

/**
 * @swagger
 * /api/v1/user/businesses/{businessId}/chat:
 *   post:
 *     summary: Send a chat message
 *     description: Send a message to the business chat AI assistant (non-authenticated)
 *     tags: [Business Chat]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID
 *         example: 27
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ChatMessage'
 *     responses:
 *       200:
 *         description: Chat response generated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ChatResponse'
 *       400:
 *         description: Validation error or invalid message
 *       404:
 *         description: Business not found
 *       500:
 *         description: Internal server error
 */
router.post('/businesses/:businessId/chat', businessChatController.handleChatMessage);

/**
 * @swagger
 * /api/v1/user/businesses/{businessId}/chat/session/{sessionId}:
 *   get:
 *     summary: Get chat session information
 *     description: Get details about a specific chat session (non-authenticated)
 *     tags: [Business Chat]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID
 *         example: 27
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *         description: Chat session ID
 *         example: "chat_1642234567890_abc123def"
 *     responses:
 *       200:
 *         description: Session information retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   $ref: '#/components/schemas/SessionInfo'
 *       400:
 *         description: Session ID is required
 *       500:
 *         description: Internal server error
 */
router.get('/businesses/:businessId/chat/session/:sessionId', businessChatController.getSessionInfo);

/**
 * @swagger
 * /api/v1/user/businesses/{businessId}/chat/session/{sessionId}:
 *   delete:
 *     summary: Clear chat session
 *     description: Clear/delete a specific chat session (non-authenticated)
 *     tags: [Business Chat]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID
 *         example: 27
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *         description: Chat session ID
 *         example: "chat_1642234567890_abc123def"
 *     responses:
 *       200:
 *         description: Session cleared successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: "Session cleared successfully"
 *       400:
 *         description: Session ID is required
 *       500:
 *         description: Internal server error
 */
router.delete('/businesses/:businessId/chat/session/:sessionId', businessChatController.clearSession);

/**
 * @swagger
 * /api/v1/user/businesses/{businessId}/chat/suggestions:
 *   get:
 *     summary: Get chat suggestions
 *     description: Get conversation suggestions based on business context and query type (non-authenticated)
 *     tags: [Business Chat]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID
 *         example: 27
 *       - in: query
 *         name: queryType
 *         required: false
 *         schema:
 *           type: string
 *           enum: [booking, services, promotions, combos, business_info, reviews, general]
 *           default: general
 *         description: Type of suggestions to get
 *         example: "services"
 *     responses:
 *       200:
 *         description: Suggestions retrieved successfully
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
 *                     suggestions:
 *                       type: array
 *                       items:
 *                         type: string
 *                       example: ["What's your most popular service?", "Do you have any combo packages?", "What are your current promotions?"]
 *                     queryType:
 *                       type: string
 *                       example: "services"
 *                     businessName:
 *                       type: string
 *                       example: "Bella Nails & Spa"
 *       404:
 *         description: Business not found
 *       500:
 *         description: Internal server error
 */
router.get('/businesses/:businessId/chat/suggestions', businessChatController.getChatSuggestions);

/**
 * @swagger
 * /api/v1/user/businesses/{businessId}/chat/context:
 *   get:
 *     summary: Get business context summary
 *     description: Get business context summary used by the chat AI (non-authenticated, for debugging)
 *     tags: [Business Chat]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID
 *         example: 27
 *     responses:
 *       200:
 *         description: Business context retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   $ref: '#/components/schemas/BusinessContext'
 *       404:
 *         description: Business not found
 *       500:
 *         description: Internal server error
 */
router.get('/businesses/:businessId/chat/context', businessChatController.getBusinessContext);

module.exports = router; 