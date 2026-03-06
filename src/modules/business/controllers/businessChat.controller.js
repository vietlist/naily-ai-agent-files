const businessChatService = require('../services/businessChat.service');

class BusinessChatController {
  /**
   * Handle chat message
   * POST /api/v1/businesses/:businessId/chat
   */
  async handleChatMessage(req, res) {
    try {
      const { businessId } = req.params;
      const { message, sessionId, phoneNumber } = req.body;

      // Validate businessId
      if (!businessId || isNaN(parseInt(businessId))) {
        return res.status(400).json({
          success: false,
          message: 'Valid business ID is required'
        });
      }

      // Validate required fields
      if (!message || typeof message !== 'string' || message.trim().length === 0) {
        return res.status(400).json({
          success: false,
          message: 'Message is required'
        });
      }

      if (message.length > 1000) {
        return res.status(400).json({
          success: false,
          message: 'Message too long (max 1000 characters)'
        });
      }

      // Validate sessionId if provided
      if (sessionId && typeof sessionId !== 'string') {
        return res.status(400).json({
          success: false,
          message: 'Session ID must be a string'
        });
      }

      // Validate phoneNumber if provided (accept digits and formatting, store cleaned 10-digit)
      let cleanedPhone = null;
      if (phoneNumber !== undefined) {
        if (phoneNumber === null || phoneNumber === '') {
          cleanedPhone = null;
        } else if (typeof phoneNumber !== 'string') {
          return res.status(400).json({
            success: false,
            message: 'phoneNumber must be a string'
          });
        } else {
          const digits = phoneNumber.replace(/\D/g, '');
          // Allow 10-digit US numbers or +1 prefixed 11-digit
          const normalized = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
          if (normalized && !/^\d{10}$/.test(normalized)) {
            return res.status(400).json({
              success: false,
              message: 'Invalid phoneNumber format. Use 10 digits without +1.'
            });
          }
          cleanedPhone = normalized || null;
        }
      }

      // Handle chat
      const chatResponse = await businessChatService.handleChat(
        parseInt(businessId),
        message.trim(),
        sessionId,
        cleanedPhone
      );

      res.json(chatResponse);

    } catch (error) {
      console.error('Error in handleChatMessage:', error);
      
      if (error.message === 'Business not found') {
        return res.status(404).json({
          success: false,
          message: 'Business not found'
        });
      }

      res.status(500).json({
        success: false,
        message: 'Internal server error',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  /**
   * Get chat session information
   * GET /api/v1/businesses/:businessId/chat/session/:sessionId
   */
  async getSessionInfo(req, res) {
    try {
      const { businessId, sessionId } = req.params;

      // Validate businessId
      if (!businessId || isNaN(parseInt(businessId))) {
        return res.status(400).json({
          success: false,
          message: 'Valid business ID is required'
        });
      }

      if (!sessionId || typeof sessionId !== 'string') {
        return res.status(400).json({
          success: false,
          message: 'Session ID is required'
        });
      }

      const sessionInfo = await businessChatService.getSessionInfo(sessionId);

      res.json({
        success: true,
        data: sessionInfo
      });

    } catch (error) {
      console.error('Error in getSessionInfo:', error);
      res.status(500).json({
        success: false,
        message: 'Internal server error',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  /**
   * Clear chat session
   * DELETE /api/v1/businesses/:businessId/chat/session/:sessionId
   */
  async clearSession(req, res) {
    try {
      const { businessId, sessionId } = req.params;

      // Validate businessId
      if (!businessId || isNaN(parseInt(businessId))) {
        return res.status(400).json({
          success: false,
          message: 'Valid business ID is required'
        });
      }

      if (!sessionId || typeof sessionId !== 'string') {
        return res.status(400).json({
          success: false,
          message: 'Session ID is required'
        });
      }

      // Clear session from Redis
      const { tokenManager } = require('../../../config/redis');
      const historyKey = `chat_session:${sessionId}`;
      await tokenManager.deleteKey(historyKey);

      res.json({
        success: true,
        message: 'Session cleared successfully'
      });

    } catch (error) {
      console.error('Error in clearSession:', error);
      res.status(500).json({
        success: false,
        message: 'Internal server error',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  /**
   * Start new chat session
   * POST /api/v1/businesses/:businessId/chat/start
   */
  async startNewSession(req, res) {
    try {
      const { businessId } = req.params;

      // Validate businessId
      if (!businessId || isNaN(parseInt(businessId))) {
        return res.status(400).json({
          success: false,
          message: 'Valid business ID is required'
        });
      }

      // Validate business exists
      const prisma = require('../../../config/database');
      const business = await prisma.new_business.findUnique({
        where: { id: parseInt(businessId) },
        select: { id: true, name: true, category_name: true, status: true }
      });

      if (!business) {
        return res.status(404).json({
          success: false,
          message: 'Business not found'
        });
      }

      if (business.status !== 'active') {
        return res.status(400).json({
          success: false,
          message: 'Business is not active'
        });
      }

      // Generate new session ID
      const sessionId = `chat_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

      res.json({
        success: true,
        data: {
          sessionId: sessionId,
          businessInfo: {
            id: business.id,
            name: business.name,
            category: business.category_name
          },
          message: `Hello! I'm here to help you with ${business.name}. What can I assist you with today?`,
              suggestions: [
                "Book an appointment",
                "Cancel an appointment",
                "What services do you offer?",
                "Do you have any current deals?",
                "What are your hours?"
              ]
        }
      });

    } catch (error) {
      console.error('Error in startNewSession:', error);
      res.status(500).json({
        success: false,
        message: 'Internal server error',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  /**
   * Get chat suggestions based on business context
   * GET /api/v1/businesses/:businessId/chat/suggestions
   */
  async getChatSuggestions(req, res) {
    try {
      const { businessId } = req.params;
      const { queryType = 'general' } = req.query;

      // Validate businessId
      if (!businessId || isNaN(parseInt(businessId))) {
        return res.status(400).json({
          success: false,
          message: 'Valid business ID is required'
        });
      }

      // Validate queryType
      const validQueryTypes = ['booking', 'services', 'promotions', 'combos', 'business_info', 'reviews', 'general'];
      if (queryType && !validQueryTypes.includes(queryType)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid query type'
        });
      }

      // Load business context for suggestions
      const businessContext = await businessChatService.getBusinessContext(parseInt(businessId));
      const intentKey = (queryType || 'general').toUpperCase();
      const suggestions = businessChatService.buildSuggestions(intentKey, queryType, businessContext);

      res.json({
        success: true,
        data: {
          suggestions: suggestions,
          queryType: queryType,
          businessName: businessContext.name
        }
      });

    } catch (error) {
      console.error('Error in getChatSuggestions:', error);
      
      if (error.message === 'Business not found') {
        return res.status(404).json({
          success: false,
          message: 'Business not found'
        });
      }

      res.status(500).json({
        success: false,
        message: 'Internal server error',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  /**
   * Get business context summary (for debugging)
   * GET /api/v1/businesses/:businessId/chat/context
   */
  async getBusinessContext(req, res) {
    try {
      const { businessId } = req.params;

      // Validate businessId
      if (!businessId || isNaN(parseInt(businessId))) {
        return res.status(400).json({
          success: false,
          message: 'Valid business ID is required'
        });
      }

      const businessContext = await businessChatService.getBusinessContext(parseInt(businessId));
      
      // Return summary without sensitive data
      const contextSummary = {
        business: {
          id: businessContext.id,
          name: businessContext.name,
          category: businessContext.category_name,
          address: businessContext.address,
          phone: businessContext.phone_number
        },
        stats: {
          totalServices: businessContext.totalServices,
          totalCombos: businessContext.totalCombos,
          totalCoupons: businessContext.totalCoupons,
          avgRating: businessContext.avgRating
        },
        availability: {
          techniciansCount: businessContext.technicians.length,
          sampleSlots: businessContext.availableSlots.slice(0, 3)
        },
        loadedAt: businessContext.loadedAt
      };

      res.json({
        success: true,
        data: contextSummary
      });

    } catch (error) {
      console.error('Error in getBusinessContext:', error);
      
      if (error.message === 'Business not found') {
        return res.status(404).json({
          success: false,
          message: 'Business not found'
        });
      }

      res.status(500).json({
        success: false,
        message: 'Internal server error',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }
}

module.exports = new BusinessChatController(); 