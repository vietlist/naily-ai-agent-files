/**
 * AI Receptionist Module
 * 
 * Provides AI-powered inbound call handling for businesses using TwiML and intelligent responses
 * based on business context loaded from the database.
 */

const AIReceptionistService = require('./services/aiReceptionist.service');
const AIReceptionistController = require('./controllers/aiReceptionist.controller');
const AIReceptionistDTO = require('./dtos/aiReceptionist.dto');
const aiReceptionistRoutes = require('./routes/aiReceptionist.route');

module.exports = {
  AIReceptionistService,
  AIReceptionistController,
  AIReceptionistDTO,
  aiReceptionistRoutes
}; 