const prisma = require('../../../config/database');
const { redis } = require('../../../config/redis');

/**
 * AI Receptionist Configuration Service
 * 
 * Manages business-specific AI receptionist settings (name and personality)
 * stored directly on the new_business table with Redis caching for fast access.
 */
class AIReceptionistConfigService {
  constructor() {
    this.redis = redis;
    this.CACHE_KEY_PREFIX = 'ai_receptionist_config:';
    this.CACHE_TTL = 1800; // 30 minutes in seconds
    this.BUSINESS_CONTEXT_KEY_PREFIX = 'business_context:';
    
    // Default values
    this.DEFAULT_NAME = 'Amanda';
    this.DEFAULT_PERSONALITY = 'friendly and professional assistant';
  }

  /**
   * Get default personality based on business category
   * @param {string} categoryName - Business category name
   * @returns {string} Default personality
   */
  getDefaultPersonalityByCategory(categoryName) {
    const category = categoryName?.toLowerCase() || '';
    
    const personalities = {
      'beauty': 'friendly and stylish beauty expert',
      'spa': 'calm and nurturing wellness specialist',
      'salon': 'trendy and professional stylist',
      'nail': 'detail-oriented and creative nail artist',
      'massage': 'soothing and therapeutic wellness expert',
      'dental': 'professional and caring dental specialist',
      'medical': 'knowledgeable and caring healthcare professional',
      'automotive': 'knowledgeable and reliable automotive expert',
      'restaurant': 'welcoming and food-passionate host',
      'retail': 'helpful and knowledgeable sales associate'
    };

    for (const [key, personality] of Object.entries(personalities)) {
      if (category.includes(key)) {
        return personality;
      }
    }

    return this.DEFAULT_PERSONALITY;
  }

  /**
   * Get AI receptionist configuration for a business
   * Checks Redis cache first, then falls back to database
   * @param {number} businessId - Business ID
   * @returns {Promise<Object>} Configuration with custom values and defaults
   */
  async getConfig(businessId) {
    try {
      const parsedBusinessId = parseInt(businessId);
      if (isNaN(parsedBusinessId)) {
        throw new Error('Invalid business ID');
      }

      // Try to get from Redis cache first
      const cacheKey = `${this.CACHE_KEY_PREFIX}${parsedBusinessId}`;
      
      try {
        const cachedConfig = await this.redis.get(cacheKey);
        if (cachedConfig) {
          console.log(`✅ Retrieved AI receptionist config from Redis cache for business ${parsedBusinessId}`);
          return JSON.parse(cachedConfig);
        }
      } catch (redisError) {
        console.warn('⚠️ Redis cache read failed, falling back to database:', redisError.message);
      }

      // Get from database - directly from new_business table
      const business = await prisma.new_business.findFirst({
        where: { id: parsedBusinessId },
        select: {
          id: true,
          name: true,
          category_name: true,
          ai_receptionist_name: true,
          ai_receptionist_personality: true,
          // Include Twilio phone for AI receptionist
          twilio_phones: {
            where: { is_active: true },
            select: {
              id: true,
              twilio_phone_number: true,
              is_active: true,
              is_verified: true
            },
            take: 1
          }
        }
      });

      if (!business) {
        throw new Error(`Business with ID ${parsedBusinessId} not found`);
      }

      // Get the AI phone number (first active Twilio phone)
      const twilioPhone = business.twilio_phones?.[0];
      const aiPhoneNumber = twilioPhone?.twilio_phone_number || null;

      // Get category-based default personality
      const defaultPersonality = this.getDefaultPersonalityByCategory(business.category_name);

      const result = {
        businessId: parsedBusinessId,
        aiPhoneNumber: aiPhoneNumber,
        aiPhoneConfigured: !!aiPhoneNumber,
        assistantName: business.ai_receptionist_name || this.DEFAULT_NAME,
        assistantPersonality: business.ai_receptionist_personality || defaultPersonality,
        isCustomized: !!(business.ai_receptionist_name && business.ai_receptionist_name !== this.DEFAULT_NAME) || 
                      !!(business.ai_receptionist_personality && business.ai_receptionist_personality !== this.DEFAULT_PERSONALITY),
        defaults: {
          assistantName: this.DEFAULT_NAME,
          assistantPersonality: defaultPersonality
        }
      };

      // Cache the result
      try {
        await this.redis.setex(cacheKey, this.CACHE_TTL, JSON.stringify(result));
        console.log(`✅ Cached AI receptionist config for business ${parsedBusinessId}`);
      } catch (redisError) {
        console.warn('⚠️ Failed to cache AI receptionist config:', redisError.message);
      }

      return result;
    } catch (error) {
      console.error('❌ Error getting AI receptionist config:', error);
      throw error;
    }
  }

  /**
   * Get the effective configuration (what AI will actually use)
   * This is used by the AI receptionist during calls
   * @param {number} businessId - Business ID
   * @returns {Promise<Object>} Effective name and personality
   */
  async getEffectiveConfig(businessId) {
    try {
      const config = await this.getConfig(businessId);
      
      return {
        aiPhoneNumber: config.aiPhoneNumber,
        aiPhoneConfigured: config.aiPhoneConfigured,
        assistantName: config.assistantName,
        assistantPersonality: config.assistantPersonality,
        isCustomized: config.isCustomized
      };
    } catch (error) {
      console.error('❌ Error getting effective AI receptionist config:', error);
      // Return safe defaults on error
      return {
        aiPhoneNumber: null,
        aiPhoneConfigured: false,
        assistantName: this.DEFAULT_NAME,
        assistantPersonality: this.DEFAULT_PERSONALITY,
        isCustomized: false
      };
    }
  }

  /**
   * Update AI receptionist configuration for a business
   * @param {number} businessId - Business ID
   * @param {Object} configData - Configuration data
   * @param {string} [configData.assistantName] - Custom assistant name
   * @param {string} [configData.assistantPersonality] - Custom assistant personality
   * @returns {Promise<Object>} Updated configuration
   */
  async updateConfig(businessId, configData) {
    try {
      const parsedBusinessId = parseInt(businessId);
      if (isNaN(parsedBusinessId)) {
        throw new Error('Invalid business ID');
      }

      // Validate business exists
      const business = await prisma.new_business.findFirst({
        where: { id: parsedBusinessId },
        select: { id: true, name: true, category_name: true }
      });

      if (!business) {
        throw new Error(`Business with ID ${parsedBusinessId} not found`);
      }

      // Validate input
      const { assistantName, assistantPersonality } = configData;

      if (assistantName !== undefined && assistantName !== null) {
        if (typeof assistantName !== 'string' || assistantName.length > 100) {
          throw new Error('Assistant name must be a string with max 100 characters');
        }
      }

      if (assistantPersonality !== undefined && assistantPersonality !== null) {
        if (typeof assistantPersonality !== 'string' || assistantPersonality.length > 500) {
          throw new Error('Assistant personality must be a string with max 500 characters');
        }
      }

      // Build update data
      const updateData = {};
      if (assistantName !== undefined) {
        updateData.ai_receptionist_name = assistantName?.trim() || this.DEFAULT_NAME;
      }
      if (assistantPersonality !== undefined) {
        updateData.ai_receptionist_personality = assistantPersonality?.trim() || this.getDefaultPersonalityByCategory(business.category_name);
      }

      // Update the business record
      const updatedBusiness = await prisma.new_business.update({
        where: { id: parsedBusinessId },
        data: updateData,
        select: {
          id: true,
          ai_receptionist_name: true,
          ai_receptionist_personality: true,
          category_name: true,
          updated_at: true
        }
      });

      console.log(`✅ Updated AI receptionist config for business ${parsedBusinessId}`);

      // Invalidate caches
      await this.invalidateCache(parsedBusinessId);

      // Get category-based default personality
      const defaultPersonality = this.getDefaultPersonalityByCategory(updatedBusiness.category_name);

      return {
        businessId: parsedBusinessId,
        assistantName: updatedBusiness.ai_receptionist_name,
        assistantPersonality: updatedBusiness.ai_receptionist_personality,
        isCustomized: (updatedBusiness.ai_receptionist_name !== this.DEFAULT_NAME) || 
                      (updatedBusiness.ai_receptionist_personality !== this.DEFAULT_PERSONALITY),
        defaults: {
          assistantName: this.DEFAULT_NAME,
          assistantPersonality: defaultPersonality
        },
        updatedAt: updatedBusiness.updated_at
      };
    } catch (error) {
      console.error('❌ Error updating AI receptionist config:', error);
      throw error;
    }
  }

  /**
   * Reset configuration to defaults
   * @param {number} businessId - Business ID
   * @returns {Promise<Object>} Default configuration
   */
  async resetToDefaults(businessId) {
    try {
      const parsedBusinessId = parseInt(businessId);
      if (isNaN(parsedBusinessId)) {
        throw new Error('Invalid business ID');
      }

      // Get business category for default personality
      const business = await prisma.new_business.findFirst({
        where: { id: parsedBusinessId },
        select: { id: true, category_name: true }
      });

      if (!business) {
        throw new Error(`Business with ID ${parsedBusinessId} not found`);
      }

      const defaultPersonality = this.getDefaultPersonalityByCategory(business.category_name);

      // Reset to defaults
      await prisma.new_business.update({
        where: { id: parsedBusinessId },
        data: {
          ai_receptionist_name: this.DEFAULT_NAME,
          ai_receptionist_personality: defaultPersonality
        }
      });

      console.log(`✅ Reset AI receptionist config to defaults for business ${parsedBusinessId}`);

      // Invalidate caches
      await this.invalidateCache(parsedBusinessId);

      return {
        businessId: parsedBusinessId,
        assistantName: this.DEFAULT_NAME,
        assistantPersonality: defaultPersonality,
        isCustomized: false,
        defaults: {
          assistantName: this.DEFAULT_NAME,
          assistantPersonality: defaultPersonality
        }
      };
    } catch (error) {
      console.error('❌ Error resetting AI receptionist config:', error);
      throw error;
    }
  }

  /**
   * Invalidate Redis cache for a business
   * Also invalidates the business_context cache to ensure AI uses updated config
   * @param {number} businessId - Business ID
   */
  async invalidateCache(businessId) {
    try {
      const parsedBusinessId = parseInt(businessId);
      
      // Invalidate AI receptionist config cache
      const configCacheKey = `${this.CACHE_KEY_PREFIX}${parsedBusinessId}`;
      await this.redis.del(configCacheKey);
      console.log(`🗑️ Invalidated AI receptionist config cache for business ${parsedBusinessId}`);

      // Also invalidate business context cache so AI receptionist picks up new config
      const contextCacheKey = `${this.BUSINESS_CONTEXT_KEY_PREFIX}${parsedBusinessId}`;
      await this.redis.del(contextCacheKey);
      console.log(`🗑️ Invalidated business context cache for business ${parsedBusinessId}`);
    } catch (error) {
      console.warn('⚠️ Failed to invalidate cache:', error.message);
    }
  }
}

module.exports = new AIReceptionistConfigService();
