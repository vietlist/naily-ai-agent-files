const aiReceptionistConfigService = require('../services/aiReceptionistConfig.service');

/**
 * AI Receptionist Configuration Controller
 * 
 * Handles API endpoints for managing business-specific AI receptionist settings
 */
class AIReceptionistConfigController {
  /**
   * Get AI receptionist configuration for a business
   * GET /api/v1/ai-receptionist/businesses/:businessId/config
   */
  async getConfig(req, res) {
    try {
      const { businessId } = req.params;

      // Validate business ID
      if (!businessId || isNaN(parseInt(businessId))) {
        return res.status(400).json({
          success: false,
          message: 'Invalid business ID',
          error: 'Business ID must be a valid number'
        });
      }

      const config = await aiReceptionistConfigService.getConfig(parseInt(businessId));

      return res.status(200).json({
        success: true,
        message: 'AI receptionist configuration retrieved successfully',
        data: config
      });
    } catch (error) {
      console.error('❌ Error getting AI receptionist config:', error);
      
      if (error.message.includes('not found')) {
        return res.status(404).json({
          success: false,
          message: 'Business not found',
          error: error.message
        });
      }

      return res.status(500).json({
        success: false,
        message: 'Failed to get AI receptionist configuration',
        error: error.message
      });
    }
  }

  /**
   * Update AI receptionist configuration for a business
   * PUT /api/v1/ai-receptionist/businesses/:businessId/config
   */
  async updateConfig(req, res) {
    try {
      const { businessId } = req.params;
      const { assistantName, assistantPersonality, isActive } = req.body;

      // Validate business ID
      if (!businessId || isNaN(parseInt(businessId))) {
        return res.status(400).json({
          success: false,
          message: 'Invalid business ID',
          error: 'Business ID must be a valid number'
        });
      }

      // Validate at least one field is provided
      if (assistantName === undefined && assistantPersonality === undefined && isActive === undefined) {
        return res.status(400).json({
          success: false,
          message: 'No configuration data provided',
          error: 'At least one of assistantName, assistantPersonality, or isActive must be provided'
        });
      }

      // Validate field lengths
      if (assistantName !== undefined && assistantName !== null) {
        if (typeof assistantName !== 'string') {
          return res.status(400).json({
            success: false,
            message: 'Invalid assistant name',
            error: 'Assistant name must be a string'
          });
        }
        if (assistantName.length > 100) {
          return res.status(400).json({
            success: false,
            message: 'Assistant name too long',
            error: 'Assistant name must be 100 characters or less'
          });
        }
      }

      if (assistantPersonality !== undefined && assistantPersonality !== null) {
        if (typeof assistantPersonality !== 'string') {
          return res.status(400).json({
            success: false,
            message: 'Invalid assistant personality',
            error: 'Assistant personality must be a string'
          });
        }
        if (assistantPersonality.length > 500) {
          return res.status(400).json({
            success: false,
            message: 'Assistant personality too long',
            error: 'Assistant personality must be 500 characters or less'
          });
        }
      }

      const config = await aiReceptionistConfigService.updateConfig(parseInt(businessId), {
        assistantName,
        assistantPersonality
      });

      return res.status(200).json({
        success: true,
        message: 'AI receptionist configuration updated successfully',
        data: config
      });
    } catch (error) {
      console.error('❌ Error updating AI receptionist config:', error);
      
      if (error.message.includes('not found')) {
        return res.status(404).json({
          success: false,
          message: 'Business not found',
          error: error.message
        });
      }

      return res.status(500).json({
        success: false,
        message: 'Failed to update AI receptionist configuration',
        error: error.message
      });
    }
  }

  /**
   * Reset AI receptionist configuration to defaults
   * DELETE /api/v1/ai-receptionist/businesses/:businessId/config
   */
  async resetConfig(req, res) {
    try {
      const { businessId } = req.params;

      // Validate business ID
      if (!businessId || isNaN(parseInt(businessId))) {
        return res.status(400).json({
          success: false,
          message: 'Invalid business ID',
          error: 'Business ID must be a valid number'
        });
      }

      const config = await aiReceptionistConfigService.resetToDefaults(parseInt(businessId));

      return res.status(200).json({
        success: true,
        message: 'AI receptionist configuration reset to defaults',
        data: config
      });
    } catch (error) {
      console.error('❌ Error resetting AI receptionist config:', error);
      
      return res.status(500).json({
        success: false,
        message: 'Failed to reset AI receptionist configuration',
        error: error.message
      });
    }
  }

  /**
   * Get effective configuration (what the AI will actually use)
   * GET /api/v1/ai-receptionist/businesses/:businessId/config/effective
   */
  async getEffectiveConfig(req, res) {
    try {
      const { businessId } = req.params;

      // Validate business ID
      if (!businessId || isNaN(parseInt(businessId))) {
        return res.status(400).json({
          success: false,
          message: 'Invalid business ID',
          error: 'Business ID must be a valid number'
        });
      }

      const config = await aiReceptionistConfigService.getEffectiveConfig(parseInt(businessId));

      return res.status(200).json({
        success: true,
        message: 'Effective AI receptionist configuration retrieved successfully',
        data: {
          businessId: parseInt(businessId),
          ...config
        }
      });
    } catch (error) {
      console.error('❌ Error getting effective AI receptionist config:', error);
      
      return res.status(500).json({
        success: false,
        message: 'Failed to get effective AI receptionist configuration',
        error: error.message
      });
    }
  }
}

module.exports = new AIReceptionistConfigController();
