const express = require('express');
const AIReceptionistController = require('../controllers/aiReceptionist.controller');
const aiReceptionistConfigController = require('../controllers/aiReceptionistConfig.controller');
const { validateBearerToken } = require('../../../middleware/auth/bearerTokenMiddleware');

// Import WebSocket routes for ultra-low latency TTS
const webSocketRoutes = require('./aiReceptionistWebSocket.route');

const router = express.Router();
const aiReceptionistController = new AIReceptionistController();

// ================================
// 🔗 WEBSOCKET ROUTES (Ultra-Low Latency TTS)
// ================================

/**
 * @swagger
 * /api/v1/ai-receptionist/websocket-twiml/{businessId}:
 *   post:
 *     summary: Generate TwiML for WebSocket-based AI receptionist (Ultra-Low Latency)
 *     description: |
 *       Generates TwiML with ConversationRelay for WebSocket-based AI interactions.
 *       This provides ultra-low latency TTS (~1 second) by streaming tokens directly to Twilio.
 *       
 *       **Performance Benefits:**
 *       - Sub-second TTS response times
 *       - Token-level streaming for immediate audio playback
 *       - Real-time conversation interruption handling
 *       - Persistent WebSocket connection eliminates HTTP round-trip delays
 *     tags: [AI Receptionist WebSocket]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID for context loading
 *         example: 1
 *     requestBody:
 *       description: Twilio webhook data for call initiation
 *       content:
 *         application/x-www-form-urlencoded:
 *           schema:
 *             type: object
 *             properties:
 *               CallSid:
 *                 type: string
 *                 description: Unique identifier for the call
 *               From:
 *                 type: string
 *                 description: Caller's phone number
 *               To:
 *                 type: string
 *                 description: Called phone number
 *     responses:
 *       200:
 *         description: ConversationRelay TwiML for WebSocket connection
 *         content:
 *           text/xml:
 *             schema:
 *               type: string
 *               example: |
 *                 <?xml version="1.0" encoding="UTF-8"?>
 *                 <Response>
 *                   <Connect>
 *                     <ConversationRelay url="wss://your-domain.com/ws/ai-receptionist/1"
 *                                        welcomeGreeting="Hello! Thank you for calling. How can I help you today?"
 *                                        ttsProvider="Google"
 *                                        voice="en-US-Standard-B"
 *                                        dtmfDetection="true"
 *                                        interruptible="true" />
 *                   </Connect>
 *                 </Response>
 *       400:
 *         description: Invalid business ID
 *       500:
 *         description: AI service error
 */

// Mount WebSocket routes
router.use('/', webSocketRoutes);

// ================================
// 🔗 PUBLIC WEBHOOK ENDPOINTS (NO AUTH) - Twilio calls these directly
// ================================

/**
 * @swagger
 * /api/v1/ai-receptionist/incoming/{businessId}:
 *   post:
 *     summary: Handle incoming calls with AI receptionist (Traditional HTTP)
 *     description: |
 *       AI-powered webhook endpoint for Twilio incoming call routing with business context.
 *       This is the traditional HTTP-based approach.
 *       
 *       **For Ultra-Low Latency:** Use `/websocket-twiml/{businessId}` instead for sub-second TTS.
 *     tags: [AI Receptionist Webhooks]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID for context loading
 *         example: 1
 *     requestBody:
 *       description: Twilio webhook data
 *       content:
 *         application/x-www-form-urlencoded:
 *           schema:
 *             type: object
 *             properties:
 *               CallSid:
 *                 type: string
 *                 description: Unique identifier for the call
 *               From:
 *                 type: string
 *                 description: Caller's phone number
 *               To:
 *                 type: string
 *                 description: Called phone number
 *               CallerName:
 *                 type: string
 *                 description: Caller's name if available
 *     responses:
 *       200:
 *         description: AI-generated TwiML response
 *         content:
 *           text/xml:
 *             schema:
 *               type: string
 *               example: |
 *                 <?xml version="1.0" encoding="UTF-8"?>
 *                 <Response>
 *                   <Say voice="alice">Hello! Thank you for calling Business Name. I'm an AI assistant here to help you...</Say>
 *                   <Gather input="speech dtmf" timeout="10">
 *                     <Say>Press 1 to speak with someone, 2 for services, or tell me how I can help.</Say>
 *                   </Gather>
 *                 </Response>
 *       400:
 *         description: Invalid business ID
 *       500:
 *         description: AI service error
 */
router.post('/incoming/:businessId', (req, res, next) => aiReceptionistController.handleIncomingCall(req, res, next));

/**
 * @swagger
 * /api/v1/ai-receptionist/process-input/{businessId}:
 *   post:
 *     summary: Process user input (speech or DTMF) with AI
 *     description: Processes user speech or keypad input and generates AI-powered responses
 *     tags: [AI Receptionist Webhooks]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID for context
 *     requestBody:
 *       description: User input from Twilio
 *       content:
 *         application/x-www-form-urlencoded:
 *           schema:
 *             type: object
 *             properties:
 *               Digits:
 *                 type: string
 *                 description: DTMF digits pressed
 *               SpeechResult:
 *                 type: string
 *                 description: Speech recognition result
 *               Confidence:
 *                 type: number
 *                 description: Speech recognition confidence
 *               CallSid:
 *                 type: string
 *                 description: Call identifier
 *               From:
 *                 type: string
 *                 description: Caller number
 *     responses:
 *       200:
 *         description: AI-processed TwiML response
 *         content:
 *           text/xml:
 *             schema:
 *               type: string
 */
router.post('/process-input/:businessId', (req, res, next) => aiReceptionistController.processUserInput(req, res, next));

/**
 * @swagger
 * /api/v1/ai-receptionist/no-input/{businessId}:
 *   post:
 *     summary: Handle no input from user (fallback to human)
 *     description: When user doesn't respond to gather, transfer to human
 *     tags: [AI Receptionist Webhooks]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID
 */
router.post('/no-input/:businessId', (req, res, next) => aiReceptionistController.handleNoInput(req, res, next));

/**
 * @swagger
 * /api/v1/ai-receptionist/dial-status/{businessId}:
 *   post:
 *     summary: Handle call transfer status from Twilio
 *     description: Webhook for Twilio dial status updates when transferring to humans
 *     tags: [AI Receptionist Webhooks]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *     requestBody:
 *       description: Dial status data from Twilio
 *       content:
 *         application/x-www-form-urlencoded:
 *           schema:
 *             type: object
 *             properties:
 *               CallSid:
 *                 type: string
 *               DialCallStatus:
 *                 type: string
 *                 enum: [completed, busy, no-answer, failed, canceled]
 *               DialCallDuration:
 *                 type: string
 *     responses:
 *       200:
 *         description: Status processed with appropriate TwiML
 *         content:
 *           text/xml:
 *             schema:
 *               type: string
 */
router.post('/dial-status/:businessId', (req, res, next) => aiReceptionistController.handleDialStatus(req, res, next));

/**
 * @swagger
 * /api/v1/ai-receptionist/voicemail/{businessId}:
 *   post:
 *     summary: Handle voicemail recording from AI receptionist
 *     description: Webhook for voicemail recordings when callers leave messages through AI receptionist
 *     tags: [AI Receptionist Webhooks]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *     requestBody:
 *       description: Voicemail data from Twilio
 *       content:
 *         application/x-www-form-urlencoded:
 *           schema:
 *             type: object
 *             properties:
 *               CallSid:
 *                 type: string
 *               RecordingUrl:
 *                 type: string
 *               RecordingSid:
 *                 type: string
 *               RecordingDuration:
 *                 type: string
 *               From:
 *                 type: string
 *               To:
 *                 type: string
 *     responses:
 *       200:
 *         description: Voicemail saved with confirmation TwiML
 *         content:
 *           text/xml:
 *             schema:
 *               type: string
 */
router.post('/voicemail/:businessId', (req, res, next) => aiReceptionistController.handleVoicemail(req, res, next));

/**
 * @swagger
 * /api/v1/ai-receptionist/transcription/{businessId}:
 *   post:
 *     summary: Handle voicemail transcription from Twilio
 *     description: Webhook for voicemail transcription updates
 *     tags: [AI Receptionist Webhooks]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *     requestBody:
 *       description: Transcription data from Twilio
 *       content:
 *         application/x-www-form-urlencoded:
 *           schema:
 *             type: object
 *             properties:
 *               RecordingSid:
 *                 type: string
 *               TranscriptionText:
 *                 type: string
 *               TranscriptionStatus:
 *                 type: string
 *     responses:
 *       200:
 *         description: Transcription processed successfully
 */
router.post('/transcription/:businessId', (req, res, next) => aiReceptionistController.handleTranscription(req, res, next));

/**
 * @swagger
 * /api/v1/ai-receptionist/test/{businessId}:
 *   get:
 *     summary: Generate test TwiML for AI receptionist
 *     description: Test endpoint to verify AI receptionist configuration and functionality
 *     tags: [AI Receptionist Webhooks]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Test TwiML generated
 *         content:
 *           text/xml:
 *             schema:
 *               type: string
 *       404:
 *         description: Business not found
 *       500:
 *         description: Configuration error
 */
router.get('/test/:businessId', (req, res, next) => aiReceptionistController.generateTestTwiML(req, res, next));

// ================================
// 🔐 AUTHENTICATED BUSINESS API ENDPOINTS
// ================================

/**
 * @swagger
 * components:
 *   schemas:
 *     AIReceptionistAnalytics:
 *       type: object
 *       properties:
 *         success:
 *           type: boolean
 *           example: true
 *         data:
 *           type: object
 *           properties:
 *             summary:
 *               type: object
 *               properties:
 *                 total_calls:
 *                   type: integer
 *                   description: Total calls handled by AI receptionist
 *                   example: 150
 *                 calls_by_status:
 *                   type: object
 *                   description: Breakdown of calls by status
 *                   example:
 *                     completed: 120
 *                     no-answer: 20
 *                     busy: 10
 *             recent_calls:
 *               type: array
 *               items:
 *                 type: object
 *                 properties:
 *                   id:
 *                     type: integer
 *                   call_sid:
 *                     type: string
 *                   from_number:
 *                     type: string
 *                   call_status:
 *                     type: string
 *                   duration:
 *                     type: integer
 *                   notes:
 *                     type: string
 *                   started_at:
 *                     type: string
 *                     format: date-time
 *                   ended_at:
 *                     type: string
 *                     format: date-time
 */

/**
 * @swagger
 * /api/v1/ai-receptionist/businesses/{businessId}/analytics:
 *   get:
 *     summary: Get AI receptionist analytics for a business
 *     description: |
 *       Retrieves analytics and statistics for AI receptionist interactions.
 *       
 *       **Required Headers:**
 *       - `Authorization: Bearer <jwt-token>`
 *       - `x-user-id: <user-id>`
 *     tags: [AI Receptionist API]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID
 *         example: 1
 *       - in: header
 *         name: x-user-id
 *         required: true
 *         schema:
 *           type: string
 *         description: User ID from authenticated session
 *         example: "1"
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date
 *         description: Start date for analytics (YYYY-MM-DD)
 *         example: "2024-01-01"
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date
 *         description: End date for analytics (YYYY-MM-DD)
 *         example: "2024-01-31"
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *           default: 100
 *         description: Number of recent calls to return
 *     responses:
 *       200:
 *         description: AI receptionist analytics retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AIReceptionistAnalytics'
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Business not found
 *       500:
 *         description: Internal server error
 */
router.get('/businesses/:businessId/analytics', validateBearerToken, (req, res, next) => aiReceptionistController.getAnalytics(req, res, next));

// ================================
// 🤖 AI RECEPTIONIST CONFIGURATION ENDPOINTS
// ================================

/**
 * @swagger
 * components:
 *   schemas:
 *     AIReceptionistConfig:
 *       type: object
 *       properties:
 *         businessId:
 *           type: integer
 *           description: Business ID
 *           example: 123
 *         assistantName:
 *           type: string
 *           description: Custom AI receptionist name (null if using default)
 *           example: "Sophia"
 *         assistantPersonality:
 *           type: string
 *           description: Custom AI receptionist personality (null if using default)
 *           example: "warm and professional spa specialist"
 *         isActive:
 *           type: boolean
 *           description: Whether custom config is active
 *           example: true
 *         isCustomized:
 *           type: boolean
 *           description: Whether business has custom configuration
 *           example: true
 *         defaults:
 *           type: object
 *           properties:
 *             assistantName:
 *               type: string
 *               description: System default name based on business ID
 *               example: "Amanda"
 *             assistantPersonality:
 *               type: string
 *               description: System default personality based on business category
 *               example: "friendly and stylish beauty expert"
 *         createdAt:
 *           type: string
 *           format: date-time
 *         updatedAt:
 *           type: string
 *           format: date-time
 * 
 *     AIReceptionistConfigUpdate:
 *       type: object
 *       properties:
 *         assistantName:
 *           type: string
 *           maxLength: 100
 *           description: Custom name for AI receptionist
 *           example: "Sophia"
 *         assistantPersonality:
 *           type: string
 *           maxLength: 500
 *           description: Custom personality description
 *           example: "warm and professional spa specialist who loves helping clients feel their best"
 *         isActive:
 *           type: boolean
 *           description: Whether to use custom config
 *           example: true
 */

/**
 * @swagger
 * /api/v1/ai-receptionist/businesses/{businessId}/config:
 *   get:
 *     summary: Get AI receptionist configuration for a business
 *     description: |
 *       Retrieves the current AI receptionist configuration including custom settings and system defaults.
 *       
 *       **Required Headers:**
 *       - `Authorization: Bearer <jwt-token>`
 *       - `x-user-id: <user-id>`
 *     tags: [AI Receptionist Configuration]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID
 *         example: 123
 *       - in: header
 *         name: x-user-id
 *         required: true
 *         schema:
 *           type: string
 *         description: User ID from authenticated session
 *     responses:
 *       200:
 *         description: Configuration retrieved successfully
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
 *                   example: "AI receptionist configuration retrieved successfully"
 *                 data:
 *                   $ref: '#/components/schemas/AIReceptionistConfig'
 *       400:
 *         description: Invalid business ID
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Business not found
 *       500:
 *         description: Internal server error
 */
router.get('/businesses/:businessId/config', validateBearerToken, (req, res, next) => aiReceptionistConfigController.getConfig(req, res, next));

/**
 * @swagger
 * /api/v1/ai-receptionist/businesses/{businessId}/config:
 *   put:
 *     summary: Update AI receptionist configuration for a business
 *     description: |
 *       Creates or updates the AI receptionist configuration for a business.
 *       Business owners can customize the assistant name and personality.
 *       
 *       **Required Headers:**
 *       - `Authorization: Bearer <jwt-token>`
 *       - `x-user-id: <user-id>`
 *       
 *       **Notes:**
 *       - Set `assistantName` to `null` to use system default
 *       - Set `assistantPersonality` to `null` to use category-based default
 *       - Changes take effect immediately for new calls
 *     tags: [AI Receptionist Configuration]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID
 *         example: 123
 *       - in: header
 *         name: x-user-id
 *         required: true
 *         schema:
 *           type: string
 *         description: User ID from authenticated session
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/AIReceptionistConfigUpdate'
 *           examples:
 *             customNameAndPersonality:
 *               summary: Set custom name and personality
 *               value:
 *                 assistantName: "Sophia"
 *                 assistantPersonality: "warm and professional spa specialist"
 *             customNameOnly:
 *               summary: Set custom name only (use default personality)
 *               value:
 *                 assistantName: "Alex"
 *             resetToDefault:
 *               summary: Reset name to default
 *               value:
 *                 assistantName: null
 *     responses:
 *       200:
 *         description: Configuration updated successfully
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
 *                   example: "AI receptionist configuration updated successfully"
 *                 data:
 *                   $ref: '#/components/schemas/AIReceptionistConfig'
 *       400:
 *         description: Invalid input data
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Business not found
 *       500:
 *         description: Internal server error
 */
router.put('/businesses/:businessId/config', validateBearerToken, (req, res, next) => aiReceptionistConfigController.updateConfig(req, res, next));

/**
 * @swagger
 * /api/v1/ai-receptionist/businesses/{businessId}/config:
 *   delete:
 *     summary: Reset AI receptionist configuration to defaults
 *     description: |
 *       Deletes custom configuration and resets to system defaults.
 *       
 *       **Required Headers:**
 *       - `Authorization: Bearer <jwt-token>`
 *       - `x-user-id: <user-id>`
 *     tags: [AI Receptionist Configuration]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID
 *         example: 123
 *       - in: header
 *         name: x-user-id
 *         required: true
 *         schema:
 *           type: string
 *         description: User ID from authenticated session
 *     responses:
 *       200:
 *         description: Configuration reset successfully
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
 *                   example: "AI receptionist configuration reset to defaults"
 *                 data:
 *                   $ref: '#/components/schemas/AIReceptionistConfig'
 *       400:
 *         description: Invalid business ID
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal server error
 */
router.delete('/businesses/:businessId/config', validateBearerToken, (req, res, next) => aiReceptionistConfigController.resetConfig(req, res, next));

/**
 * @swagger
 * /api/v1/ai-receptionist/businesses/{businessId}/config/effective:
 *   get:
 *     summary: Get effective AI receptionist configuration
 *     description: |
 *       Returns the actual configuration that will be used by the AI receptionist.
 *       This combines custom settings with defaults where custom values are not set.
 *       
 *       **Required Headers:**
 *       - `Authorization: Bearer <jwt-token>`
 *       - `x-user-id: <user-id>`
 *     tags: [AI Receptionist Configuration]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Business ID
 *         example: 123
 *       - in: header
 *         name: x-user-id
 *         required: true
 *         schema:
 *           type: string
 *         description: User ID from authenticated session
 *     responses:
 *       200:
 *         description: Effective configuration retrieved successfully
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
 *                   example: "Effective AI receptionist configuration retrieved successfully"
 *                 data:
 *                   type: object
 *                   properties:
 *                     businessId:
 *                       type: integer
 *                       example: 123
 *                     assistantName:
 *                       type: string
 *                       description: The name that will be used (custom or default)
 *                       example: "Sophia"
 *                     assistantPersonality:
 *                       type: string
 *                       description: The personality that will be used (custom or default)
 *                       example: "warm and professional spa specialist"
 *                     isCustomized:
 *                       type: boolean
 *                       description: Whether any custom values are being used
 *                       example: true
 *       400:
 *         description: Invalid business ID
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal server error
 */
router.get('/businesses/:businessId/config/effective', validateBearerToken, (req, res, next) => aiReceptionistConfigController.getEffectiveConfig(req, res, next));

module.exports = router; 