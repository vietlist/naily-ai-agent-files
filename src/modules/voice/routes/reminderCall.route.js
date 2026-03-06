const express = require('express');
const router = express.Router();
const reminderCallController = require('../controllers/reminderCall.controller');

/**
 * Appointment Reminder Call Routes
 * Webhook endpoints for reminder call flow
 */

/**
 * @route POST /api/v1/voice/reminder-calls/outbound/:businessId
 * @description Initial webhook when customer answers reminder call
 * @access Public (Twilio webhook)
 */
router.post('/outbound/:businessId', 
  reminderCallController.handleOutboundReminder.bind(reminderCallController)
);

/**
 * @route POST /api/v1/voice/reminder-calls/response/:businessId
 * @description Handle customer responses during reminder call
 * @access Public (Twilio webhook)
 */
router.post('/response/:businessId', 
  reminderCallController.handleReminderResponse.bind(reminderCallController)
);

/**
 * @route POST /api/v1/voice/reminder-calls/status/:businessId
 * @description Handle call status updates
 * @access Public (Twilio webhook)
 */
router.post('/status/:businessId', 
  reminderCallController.handleCallStatus.bind(reminderCallController)
);

/**
 * @route POST /api/v1/voice/reminder-calls/fallback/:businessId
 * @description Fallback handler for errors
 * @access Public (Twilio webhook)
 */
router.post('/fallback/:businessId', 
  reminderCallController.handleFallback.bind(reminderCallController)
);

module.exports = router;

