const express = require('express');
const VoiceController = require('../controllers/voice.controller');
const { validateBearerToken } = require('../../../middleware/auth/bearerTokenMiddleware');

const router = express.Router();
const voiceController = new VoiceController();

// ================================
// 🔗 PUBLIC WEBHOOK ENDPOINTS (NO AUTH) - Twilio calls these directly
// ================================

/**
 * @swagger
 * /api/v1/voice/incoming/{businessId}:
 *   post:
 *     summary: Handle incoming calls from Twilio
 *     description: Webhook endpoint for Twilio incoming call routing
 *     tags: [Voice Webhooks]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: TwiML response
 *         content:
 *           text/xml:
 *             schema:
 *               type: string
 */
router.post('/incoming/:businessId', voiceController.handleIncomingCall);

/**
 * @swagger
 * /api/v1/voice/status/{businessId}:
 *   post:
 *     summary: Handle call status updates from Twilio
 *     description: Webhook endpoint for Twilio call status updates
 *     tags: [Voice Webhooks]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Status processed
 */
router.post('/status/:businessId', voiceController.handleCallStatus);

/**
 * @swagger
 * /api/v1/voice/dial-status/{businessId}:
 *   post:
 *     summary: Handle dial completion status from Twilio
 *     description: Webhook endpoint for Twilio dial completion status
 *     tags: [Voice Webhooks]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Dial status processed
 */
router.post('/dial-status/:businessId', voiceController.handleDialStatus);

/**
 * @swagger
 * /api/v1/voice/twiml/outbound:
 *   post:
 *     summary: TwiML for outbound calls
 *     description: Generates TwiML for outbound call routing
 *     tags: [Voice Webhooks]
 *     responses:
 *       200:
 *         description: TwiML response
 *         content:
 *           text/xml:
 *             schema:
 *               type: string
 */
router.post('/twiml/outbound', voiceController.handleOutboundTwiML);

/**
 * @swagger
 * /api/v1/voice/voicemail/{businessId}:
 *   post:
 *     summary: Handle voicemail recording webhook from Twilio
 *     description: Webhook endpoint for Twilio voicemail recordings
 *     tags: [Voice Webhooks]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Voicemail processed
 */
router.post('/voicemail/:businessId', voiceController.handleVoicemail);

/**
 * @swagger
 * /api/v1/voice/transcription/{businessId}:
 *   post:
 *     summary: Handle voicemail transcription webhook from Twilio
 *     description: Webhook endpoint for Twilio voicemail transcriptions
 *     tags: [Voice Webhooks]
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Transcription processed
 */
router.post('/transcription/:businessId', voiceController.handleTranscription);

// ================================
// 🔐 AUTHENTICATED BUSINESS API ENDPOINTS
// ================================

/**
 * @swagger
 * components:
 *   schemas:
 *     VoiceToken:
 *       type: object
 *       properties:
 *         success:
 *           type: boolean
 *           example: true
 *         data:
 *           type: object
 *           properties:
 *             token:
 *               type: string
 *               description: JWT token for Twilio Voice SDK
 *             identity:
 *               type: string
 *               description: Unique identity for the client
 *             capabilities:
 *               type: object
 *               properties:
 *                 outgoing:
 *                   type: boolean
 *                 incoming:
 *                   type: boolean
 *             expires_in:
 *               type: number
 *               example: 3600
 *     
 *     CallRequest:
 *       type: object
 *       required:
 *         - to
 *       properties:
 *         to:
 *           type: string
 *           pattern: '^\+?[1-9]\d{1,14}$'
 *           description: Phone number to call
 *           example: "+1234567890"
 *         from:
 *           type: string
 *           pattern: '^\+?[1-9]\d{1,14}$'
 *           description: Caller ID (optional, uses business number if not specified)
 *           example: "+1987654321"
 *         record:
 *           type: boolean
 *           description: Whether to record the call
 *           default: false
 *         timeout:
 *           type: number
 *           minimum: 5
 *           maximum: 60
 *           description: Call timeout in seconds
 *           default: 30
 *         call_purpose:
 *           type: string
 *           enum: [appointment_booking, customer_service, marketing, follow_up, other]
 *           default: other
 *         notes:
 *           type: string
 *           maxLength: 1000
 *           description: Optional notes about the call
 *         customer_id:
 *           type: integer
 *           description: Optional customer ID
 *         appointment_id:
 *           type: integer
 *           description: Optional appointment ID
 *     
 *     CallResponse:
 *       type: object
 *       properties:
 *         success:
 *           type: boolean
 *           example: true
 *         data:
 *           type: object
 *           properties:
 *             call_sid:
 *               type: string
 *               description: Twilio Call SID
 *             to:
 *               type: string
 *               description: Destination phone number
 *             from:
 *               type: string
 *               description: Caller ID
 *             status:
 *               type: string
 *               enum: [queued, ringing, in-progress, completed, busy, failed, no-answer, canceled]
 *             direction:
 *               type: string
 *               enum: [inbound, outbound]
 *             call_purpose:
 *               type: string
 *             notes:
 *               type: string
 *             created_at:
 *               type: string
 *               format: date-time
 */

/**
 * @swagger
 * /api/v1/voice/businesses/{businessId}/token:
 *   get:
 *     summary: Generate Twilio Voice SDK access token
 *     description: |
 *       Generates a JWT access token for Twilio Voice SDK that allows the frontend
 *       to make and receive voice calls. The token is valid for 1 hour.
 *       
 *       **Required Headers:**
 *       - `Authorization: Bearer <jwt-token>`
 *       - `x-user-id: <user-id>`
 *     tags: [Voice API]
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
 *     responses:
 *       200:
 *         description: Voice token generated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/VoiceToken'
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Business not found or not configured for voice
 *       500:
 *         description: Internal server error
 */
router.get('/businesses/:businessId/token', validateBearerToken, voiceController.generateToken);

/**
 * @swagger
 * /api/v1/voice/businesses/{businessId}/calls:
 *   post:
 *     summary: Initiate an outbound call
 *     description: |
 *       Initiates an outbound call from the business to a specified phone number.
 *       
 *       **Required Headers:**
 *       - `Authorization: Bearer <jwt-token>`
 *       - `x-user-id: <user-id>`
 *     tags: [Voice API]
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
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CallRequest'
 *     responses:
 *       201:
 *         description: Call initiated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/CallResponse'
 *       400:
 *         description: Validation error
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Business not found
 *       500:
 *         description: Internal server error
 *   get:
 *     summary: Get call logs for a business
 *     description: |
 *       Retrieves call logs for the specified business with optional filtering.
 *       
 *       **Required Headers:**
 *       - `Authorization: Bearer <jwt-token>`
 *       - `x-user-id: <user-id>`
 *     tags: [Voice API]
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
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 20
 *         description: Number of records to return
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           minimum: 0
 *           default: 0
 *         description: Number of records to skip
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [queued, ringing, in-progress, completed, busy, failed, no-answer, canceled]
 *         description: Filter by call status
 *       - in: query
 *         name: direction
 *         schema:
 *           type: string
 *           enum: [inbound, outbound]
 *         description: Filter by call direction
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date
 *         description: Start date for filtering (YYYY-MM-DD)
 *         example: "2024-01-01"
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date
 *         description: End date for filtering (YYYY-MM-DD)
 *         example: "2024-01-31"
 *     responses:
 *       200:
 *         description: Call logs retrieved successfully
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
 *                     calls:
 *                       type: array
 *                       items:
 *                         type: object
 *                     pagination:
 *                       type: object
 *                       properties:
 *                         total:
 *                           type: integer
 *                         limit:
 *                           type: integer
 *                         offset:
 *                           type: integer
 *                         hasMore:
 *                           type: boolean
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Business not found
 *       500:
 *         description: Internal server error
 */
router.post('/businesses/:businessId/calls', validateBearerToken, voiceController.initiateCall);
router.get('/businesses/:businessId/calls', validateBearerToken, voiceController.getCallLogs);

/**
 * @swagger
 * /api/v1/voice/businesses/{businessId}/analytics:
 *   get:
 *     summary: Get call analytics for a business
 *     description: |
 *       Retrieves call analytics and statistics for the specified business.
 *       
 *       **Required Headers:**
 *       - `Authorization: Bearer <jwt-token>`
 *       - `x-user-id: <user-id>`
 *     tags: [Voice API]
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
 *         name: groupBy
 *         schema:
 *           type: string
 *           enum: [day, week, month]
 *           default: day
 *         description: Group analytics by time period
 *     responses:
 *       200:
 *         description: Analytics retrieved successfully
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
 *                     summary:
 *                       type: object
 *                       properties:
 *                         total_calls:
 *                           type: integer
 *                         total_duration_minutes:
 *                           type: number
 *                         total_cost:
 *                           type: number
 *                         average_duration_minutes:
 *                           type: number
 *                         success_rate:
 *                           type: number
 *                     breakdown:
 *                       type: array
 *                       items:
 *                         type: object
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Business not found
 *       500:
 *         description: Internal server error
 */
router.get('/businesses/:businessId/analytics', validateBearerToken, voiceController.getCallAnalytics);

/**
 * @swagger
 * /api/v1/voice/businesses/{businessId}/setup:
 *   post:
 *     summary: Setup Twilio phone configuration for business
 *     description: |
 *       Configures Twilio phone settings for a business. This endpoint allows
 *       businesses to set up their Twilio integration.
 *       
 *       **Required Headers:**
 *       - `Authorization: Bearer <jwt-token>`
 *       - `x-user-id: <user-id>`
 *     tags: [Voice API]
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
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - twilio_phone_number
 *               - twilio_account_sid
 *               - twilio_auth_token
 *             properties:
 *               twilio_phone_number:
 *                 type: string
 *                 pattern: '^\+?[1-9]\d{1,14}$'
 *                 description: Twilio phone number for the business
 *                 example: "+1234567890"
 *               twilio_account_sid:
 *                 type: string
 *                 description: Twilio Account SID
 *                 example: "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
 *               twilio_auth_token:
 *                 type: string
 *                 description: Twilio Auth Token
 *               twilio_api_key:
 *                 type: string
 *                 description: Twilio API Key (optional)
 *               twilio_api_secret:
 *                 type: string
 *                 description: Twilio API Secret (optional)
 *               twiml_app_sid:
 *                 type: string
 *                 description: TwiML Application SID (optional)
 *               monthly_limit_minutes:
 *                 type: integer
 *                 minimum: 0
 *                 default: 1000
 *                 description: Monthly call limit in minutes
 *               cost_per_minute:
 *                 type: number
 *                 minimum: 0
 *                 default: 0.02
 *                 description: Cost per minute for calls
 *     responses:
 *       201:
 *         description: Twilio configuration created successfully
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
 *                     id:
 *                       type: integer
 *                     business_id:
 *                       type: integer
 *                     twilio_phone_number:
 *                       type: string
 *                     is_verified:
 *                       type: boolean
 *                     created_at:
 *                       type: string
 *                       format: date-time
 *       400:
 *         description: Validation error
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Business not found
 *       409:
 *         description: Configuration already exists
 *       500:
 *         description: Internal server error
 */
router.post('/businesses/:businessId/setup', validateBearerToken, voiceController.setupTwilioPhone);

/**
 * @swagger
 * /api/v1/voice/businesses/{businessId}/voicemails:
 *   get:
 *     summary: Get voicemails for a business
 *     description: |
 *       Retrieves voicemail recordings for the specified business.
 *       
 *       **Required Headers:**
 *       - `Authorization: Bearer <jwt-token>`
 *       - `x-user-id: <user-id>`
 *     tags: [Voice API]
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
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 20
 *         description: Number of records to return
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           minimum: 0
 *           default: 0
 *         description: Number of records to skip
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [new, listened, archived]
 *         description: Filter by voicemail status
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date
 *         description: Start date for filtering (YYYY-MM-DD)
 *         example: "2024-01-01"
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date
 *         description: End date for filtering (YYYY-MM-DD)
 *         example: "2024-01-31"
 *     responses:
 *       200:
 *         description: Voicemails retrieved successfully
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
 *                     voicemails:
 *                       type: array
 *                       items:
 *                         type: object
 *                     pagination:
 *                       type: object
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Business not found
 *       500:
 *         description: Internal server error
 */
router.get('/businesses/:businessId/voicemails', validateBearerToken, voiceController.getVoicemails);

/**
 * @swagger
 * /api/v1/voice/businesses/{businessId}/voicemails/{voicemailId}:
 *   put:
 *     summary: Update voicemail details
 *     description: |
 *       Updates voicemail details like notes or status.
 *       
 *       **Required Headers:**
 *       - `Authorization: Bearer <jwt-token>`
 *       - `x-user-id: <user-id>`
 *     tags: [Voice API]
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
 *       - in: path
 *         name: voicemailId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Voicemail ID
 *         example: 1
 *       - in: header
 *         name: x-user-id
 *         required: true
 *         schema:
 *           type: string
 *         description: User ID from authenticated session
 *         example: "1"
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [new, listened, archived]
 *                 description: Voicemail status
 *               notes:
 *                 type: string
 *                 maxLength: 1000
 *                 description: Notes about the voicemail
 *     responses:
 *       200:
 *         description: Voicemail updated successfully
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
 *       400:
 *         description: Validation error
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Voicemail not found
 *       500:
 *         description: Internal server error
 */
router.put('/businesses/:businessId/voicemails/:voicemailId', validateBearerToken, voiceController.updateVoicemail);

module.exports = router; 