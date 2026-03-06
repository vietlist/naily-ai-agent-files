const express = require('express');
const AIReceptionistWebSocketController = require('../controllers/aiReceptionistWebSocket.controller');

const router = express.Router();
const aiReceptionistWSController = new AIReceptionistWebSocketController();

/**
 * AI Receptionist WebSocket Routes
 * 
 * Routes for ultra-low latency voice interactions using Twilio ConversationRelay
 * with WebSocket streaming for sub-second TTS response times
 */

/**
 * Generate TwiML that connects to WebSocket for streaming AI responses
 * POST /api/v1/ai-receptionist/websocket-twiml/:businessId
 * 
 * This endpoint replaces the traditional TwiML approach with ConversationRelay
 * for ultra-low latency voice interactions
 */
router.post('/websocket-twiml/:businessId', async (req, res, next) => {
  await aiReceptionistWSController.generateWebSocketTwiML(req, res, next);
});

/**
 * Generate WebSocket TwiML for inbound calls (accessible via URL parameter)
 * This allows the incoming/:businessId endpoint to redirect to WebSocket mode
 * when ?useWebSocket=true is specified
 */
router.post('/inbound-websocket-twiml/:businessId', async (req, res, next) => {
  try {
    const { businessId } = req.params;
    const callData = req.body;
    
    // Get business context
    const aiReceptionistService = new (require('../services/aiReceptionist.service'))();
    const businessContext = await aiReceptionistService.getBusinessContext(parseInt(businessId));
    
    if (!businessContext) {
      return res.status(400).type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Say>Sorry, we could not process your call. Please try again.</Say>
        </Response>`);
    }
    
    // Generate AI welcome response for WebSocket streaming
    const aiResult = await aiReceptionistService.handleInboundCallWithAI(
      parseInt(businessId),
      callData.From,
      callData.CallSid,
      'welcome'
    );
    
         // Generate WebSocket TwiML with AI-generated welcome message
     const websocketTwiML = aiReceptionistWSController.generateWebSocketTwiMLContent({
       ...callData,
       aiResponse: aiResult.aiResponse,
       CallSid: callData.CallSid,
       callSid: callData.CallSid
     }, businessContext);
    
    res.type('text/xml');
    res.send(websocketTwiML);
    
  } catch (error) {
    console.error('❌ Error generating inbound WebSocket TwiML:', error);
    res.status(500).type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
      <Response>
        <Say>Sorry, we're experiencing technical difficulties. Please try calling back later.</Say>
      </Response>`);
  }
});

/**
 * WebSocket connection handler is set up in the main server file
 * The actual WebSocket endpoint will be: /ws/ai-receptionist/:businessId
 * 
 * This is handled in the Express server setup with WebSocket upgrade handling
 */

module.exports = router; 