const prisma = require('../../../config/database');
const { redis } = require('../../../config/redis');
const chiaTurnEngine = require('../../../services/chiaTurnEngine');

/**
 * AI Receptionist Appointment Booking Service
 * 
 * Handles appointment booking specifically for AI receptionist calls:
 * - Individual bookings only (groups directed to website)
 * - Uses cached business data for fast service lookup
 * - Real-time technician availability checking
 * - Smart time slot recommendations based on workload
 * - Multiple service booking support
 */
class AIAppointmentBookingService {
  constructor() {
    this.redis = redis;
    this.APPOINTMENT_BUFFER_MINUTES = 15; // Buffer between appointments
    this.MAX_RECOMMENDED_SLOTS = 5; // Maximum slots to recommend
    this.SLOT_INTERVAL_MINUTES = 30; // Time slot intervals
  }

  /**
   * Get available services and combos for booking
   * @param {number} businessId - Business ID
   * @returns {Promise<Object>} Available services and combos with pricing
   */
  async getAvailableServices(businessId) {
    try {
      // Get cached business data (fast)
      const businessContext = await this.getBusinessContextFromCache(businessId);
      
      if (!businessContext) {
        throw new Error('Business data not available');
      }

      // Filter active services with pricing and allow_booking enabled
      const availableServices = businessContext.custom_services
        ?.filter(service => service.is_active && service.advertised_price > 0 && service.allow_booking !== false)
        ?.map(service => ({
          id: service.id,
          name: service.name,
          description: service.description,
          price: parseFloat(service.advertised_price),
          duration: service.duration || 60,
          category: service.category
        })) || [];

      // Filter active combos with pricing
      const availableCombos = businessContext.combo_services
        ?.filter(combo => combo.status === 'active' && combo.advertised_price > 0)
        ?.map(combo => ({
          id: combo.id,
          name: combo.name,
          description: combo.description,
          price: parseFloat(combo.advertised_price),
          discount_percentage: combo.discount_percentage,
          type: 'combo'
        })) || [];

      // Get popular services (based on price range)
      const sortedServices = availableServices.sort((a, b) => a.price - b.price);
      const popularServices = sortedServices.slice(0, 8); // Top 8 most affordable

      console.log(`📋 Found ${availableServices.length} services, ${availableCombos.length} combos for business ${businessId}`);

      return {
        services: availableServices,
        combos: availableCombos,
        popularServices,
        priceRange: {
          min: availableServices.length > 0 ? Math.min(...availableServices.map(s => s.price)) : 0,
          max: availableServices.length > 0 ? Math.max(...availableServices.map(s => s.price)) : 0
        },
        totalOptions: availableServices.length + availableCombos.length
      };

    } catch (error) {
      console.error('❌ Error getting available services:', error);
      return {
        services: [],
        combos: [],
        popularServices: [],
        priceRange: { min: 0, max: 0 },
        totalOptions: 0
      };
    }
  }

  /**
   * Find available technicians for specific services
   * @param {number} businessId - Business ID
   * @param {Array} serviceIds - Array of service IDs
   * @returns {Promise<Array>} Available technicians with their skills
   */
  async getAvailableTechnicians(businessId, serviceIds) {
    try {
      console.log(`🔍 Finding technicians for services: ${serviceIds.join(', ')}`);

      // Get services with their skill requirements
      const servicesWithSkills = await prisma.business_custom_service.findMany({
        where: {
          id: { in: serviceIds },
          business_id: businessId,
          is_active: true
        },
        include: {
          required_skills: {
            include: {
              skill: true
            }
          },
          assigned_technicians: {
            include: {
              technician: {
                select: {
                  id: true,
                  full_name: true,
                  status: true,
                  allow_online_booking: true
                }
              }
            }
          }
        }
      });

      // Get all required skills
      const requiredSkillIds = new Set();
      servicesWithSkills.forEach(service => {
        service.required_skills.forEach(skill => {
          requiredSkillIds.add(skill.skill_id);
        });
      });

      // Find technicians who have all required skills and are assigned to services
      const availableTechnicians = await prisma.technician.findMany({
        where: {
          business_id: businessId,
          status: 'active',
          allow_online_booking: true
        },
        include: {
          technician_skills: {
            include: {
              skill: true
            }
          },
          service_assignments: {
            where: {
              service_id: { in: serviceIds }
            }
          }
        }
      });

      // Filter technicians based on skills and service assignments
      const qualifiedTechnicians = availableTechnicians.filter(technician => {
        // Check if technician is assigned to at least one of the requested services
        const hasServiceAssignment = technician.service_assignments.length > 0;

        // Check if technician has all required skills
        const technicianSkillIds = new Set(
          technician.technician_skills.map(skill => skill.skill_id)
        );

        const hasRequiredSkills = Array.from(requiredSkillIds).every(skillId => 
          technicianSkillIds.has(skillId)
        );

        // HOTFIX: Allow booking if technician is assigned to services, even if skills don't match perfectly
        // This handles cases where skill IDs may be inconsistent in the database
        console.log(`      👤 ${technician.full_name}: assigned=${hasServiceAssignment}, skills_match=${hasRequiredSkills || requiredSkillIds.size === 0}`);

        // For now, just require service assignment - skills matching can be enforced later when data is consistent
        return hasServiceAssignment;
      });

      console.log(`👥 Found ${qualifiedTechnicians.length} qualified technicians`);

      return qualifiedTechnicians.map(tech => ({
        id: tech.id,
        name: tech.full_name,
        skills: tech.technician_skills.map(skill => skill.skill.name),
        serviceAssignments: tech.service_assignments.map(assignment => assignment.service_id)
      }));

    } catch (error) {
      console.error('❌ Error getting available technicians:', error);
      return [];
    }
  }

  /**
   * Get recommended time slots for appointment booking
   * @param {number} businessId - Business ID
   * @param {Array} serviceIds - Array of service IDs
   * @param {string} preferredDate - Preferred date (YYYY-MM-DD) or 'today'/'tomorrow'
   * @param {string} preferredTime - Preferred time ('morning', 'afternoon', 'evening', or 'HH:MM')
   * @returns {Promise<Object>} Recommended time slots with technician assignments
   */
  async getRecommendedTimeSlots(businessId, serviceIds, preferredDate = 'today', preferredTime = 'any') {
    try {
      console.log(`📅 Getting time slots for ${serviceIds.length} services on ${preferredDate} at ${preferredTime}`);

      const isChiaTurn = await chiaTurnEngine.isChiaTurnEnabled(businessId);

      // Parse preferred date
      const targetDate = this.parsePreferredDate(preferredDate);
      
      // Get business hours for the target date
      const businessHours = await this.getBusinessHours(businessId, targetDate);
      
      if (!businessHours.isOpen) {
        return {
          date: targetDate,
          isBusinessOpen: false,
          message: businessHours.message,
          recommendedSlots: [],
          alternativeDates: await this.getAlternativeDates(businessId, 7)
        };
      }

      // Get available technicians
      const technicians = await this.getAvailableTechnicians(businessId, serviceIds);
      
      if (technicians.length === 0) {
        return {
          date: targetDate,
          isBusinessOpen: true,
          message: 'No technicians available for selected services',
          recommendedSlots: [],
          services: serviceIds
        };
      }

      // Calculate total service duration
      const totalDuration = await this.calculateTotalDuration(serviceIds);
      
      // Get time slots for each technician
      const technicianSlots = await Promise.all(
        technicians.map(tech => 
          this.getTechnicianAvailableSlots(businessId, tech.id, targetDate, businessHours, totalDuration)
        )
      );

      if (isChiaTurn) {
        // Chia-Turn mode: return slots based on business availability,
        // not specific technician. Tech is assigned at service start.
        const rankedSlots = this.rankTimeSlotsChiaTurn(
          technicianSlots, targetDate, preferredTime, totalDuration
        );

        console.log(`⭐ Generated ${rankedSlots.length} Chia-Turn time slots`);

        return {
          date: targetDate,
          isBusinessOpen: true,
          businessHours: {
            open: businessHours.openTime,
            close: businessHours.closeTime
          },
          totalDuration: totalDuration,
          recommendedSlots: rankedSlots,
          totalAvailableSlots: rankedSlots.length,
          techniciansAvailable: technicians.length,
          isChiaTurnEnabled: true,
          technicianAssignment: 'deferred'
        };
      }

      // Normal mode: existing ranking logic
      const rankedSlots = await this.rankTimeSlots(
        technicianSlots,
        technicians,
        targetDate,
        preferredTime,
        totalDuration
      );

      // Get top recommendations
      const recommendedSlots = rankedSlots.slice(0, this.MAX_RECOMMENDED_SLOTS);

      console.log(`⭐ Generated ${recommendedSlots.length} recommended time slots`);

      return {
        date: targetDate,
        isBusinessOpen: true,
        businessHours: {
          open: businessHours.openTime,
          close: businessHours.closeTime
        },
        totalDuration: totalDuration,
        recommendedSlots: recommendedSlots,
        totalAvailableSlots: rankedSlots.length,
        techniciansAvailable: technicians.length
      };

    } catch (error) {
      console.error('❌ Error getting recommended time slots:', error);
      return {
        date: preferredDate,
        isBusinessOpen: false,
        message: 'Unable to check availability',
        recommendedSlots: []
      };
    }
  }

  /**
   * Book an appointment for the customer
   * @param {Object} bookingData - Booking details
   * @returns {Promise<Object>} Booking confirmation
   */
  async bookAppointment(bookingData) {
    try {
      const {
        businessId,
        customerPhone,
        customerName,
        customerEmail,
        userId,
        serviceIds,
        technicianId,
        appointmentDate,
        startTime,
        notes
      } = bookingData;

      console.log(`📝 Booking appointment for ${customerName} on ${appointmentDate} at ${startTime}`);

      const isChiaTurn = await chiaTurnEngine.isChiaTurnEnabled(businessId);

      // Resolve registered user by phone if userId is not provided (align with API behavior)
      let effectiveUserId = userId || null;
      let effectiveName = customerName || null;
      let effectiveEmail = customerEmail || null;
      if (!effectiveUserId && customerPhone) {
        try {
          const cleanPhone = String(customerPhone).replace(/^\+?1?/, '').replace(/\D/g, '');
          const last10 = cleanPhone.slice(-10);
          // 1) Look up business_customer → user by phone
          const bc = await prisma.business_customer.findFirst({
            where: {
              business_id: businessId,
              user: {
                phoneNumber: { endsWith: last10 }
              }
            },
            include: { user: true }
          });
          if (bc?.user) {
            effectiveUserId = bc.user.id;
            const displayName = [bc.user.firstName, bc.user.lastName].filter(Boolean).join(' ') || bc.user.userName || effectiveName;
            effectiveName = displayName || effectiveName;
            effectiveEmail = bc.user.email || effectiveEmail;
            console.log(`✅ Resolved registered user via business_customer: user_id=${effectiveUserId}`);
          } else {
            // 2) Fallback: any registered user by phone
            const u = await prisma.user.findFirst({
              where: { phoneNumber: { endsWith: last10 } }
            });
            if (u) {
              effectiveUserId = u.id;
              const displayName = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.userName || effectiveName;
              effectiveName = displayName || effectiveName;
              effectiveEmail = u.email || effectiveEmail;
              console.log(`✅ Resolved registered user by phone: user_id=${effectiveUserId}`);
            }
          }
        } catch (resolveErr) {
          console.warn('⚠️ User resolution by phone failed (will proceed as guest):', resolveErr?.message || resolveErr);
        }
      }

      // Validate availability one more time
      // Chia-Turn: skip specific-technician validation since tech is assigned at service start
      if (!isChiaTurn) {
        const isStillAvailable = await this.validateTimeSlotAvailability(
          businessId,
          technicianId,
          appointmentDate,
          startTime,
          serviceIds
        );

        if (!isStillAvailable.available) {
          return {
            success: false,
            message: 'Selected time slot is no longer available',
            reason: isStillAvailable.reason,
            suggestedAlternatives: await this.getAlternativeSlots(businessId, serviceIds, appointmentDate, 3)
          };
        }
      }

      // Get service details and calculate pricing
      const serviceDetails = await this.getServiceDetails(serviceIds);
      const totalAmount = serviceDetails.reduce((sum, service) => sum + service.price, 0);
      const totalDuration = serviceDetails.reduce((sum, service) => sum + service.duration, 0);
      const endTime = this.addMinutesToTime(startTime, totalDuration);

      // Create appointment using transaction
      const appointment = await prisma.$transaction(async (tx) => {
        // Create main appointment
        const newAppointment = await tx.appointment.create({
          data: {
            business_id: businessId,
            customer_id: effectiveUserId || null,
            is_group_booking: false, // AI receptionist only handles individual bookings
            scheduled_date: new Date(appointmentDate),
            start_time: startTime,
            end_time: endTime,
            total_amount: totalAmount,
            status: 'confirmed', // AI bookings are automatically confirmed
            payment_status: 'unpaid',
            pay_at_venue: true, // Default for phone bookings
            notes: notes || `Booked via AI receptionist for ${customerName}`,
            created_at: new Date()
          }
        });

        // Create participant (registered user or guest)
        const participant = await tx.appointment_participant.create({
          data: effectiveUserId ? {
            appointment_id: newAppointment.id,
            user_id: effectiveUserId,
            participant_type: 'user'
          } : {
            appointment_id: newAppointment.id,
            guest_name: effectiveName,
            guest_email: effectiveEmail,
            guest_phone: customerPhone,
            participant_type: 'guest'
          }
        });

        // Create appointment services
        let serviceStartTime = startTime;
        for (const service of serviceDetails) {
          const serviceEndTime = this.addMinutesToTime(serviceStartTime, service.duration);
          
          await tx.appointment_service.create({
            data: {
              appointment_id: newAppointment.id,
              participant_id: participant.id,
              service_id: service.id,
              technician_id: isChiaTurn ? null : technicianId,
              amount: service.price,
              duration_minutes: service.duration,
              service_start_time: serviceStartTime,
              service_end_time: serviceEndTime,
              status: 'scheduled'
            }
          });

          serviceStartTime = serviceEndTime; // Next service starts when previous ends
        }

        return newAppointment;
      });

      console.log(`✅ Appointment booked successfully: ID ${appointment.id}`);

      // Log AI revenue metric (async, don't wait)
      setImmediate(async () => {
        try {
          const aiAutomationMetricsService = require('../../../services/aiAutomationMetricsService');
          await aiAutomationMetricsService.logAIRevenue({
            businessId: businessId,
            appointmentId: appointment.id,
            revenueAmount: totalAmount,
            sourceType: 'ai_receptionist',
            metadata: {
              customerName: customerName,
              serviceIds: serviceIds,
              callSid: bookingData.callSid || null
            }
          });
        } catch (error) {
          console.error('Error logging AI revenue:', error);
        }
      });

      return {
        success: true,
        message: 'Appointment booked successfully',
        appointmentId: appointment.id,
        details: {
          date: appointmentDate,
          time: `${startTime} - ${endTime}`,
          duration: `${totalDuration} minutes`,
          services: serviceDetails.map(s => s.name),
          totalAmount: totalAmount,
          paymentMethod: 'Pay at venue',
          status: 'Pending confirmation'
        }
      };

    } catch (error) {
      console.error('❌ Error booking appointment:', error);
      return {
        success: false,
        message: 'Unable to book appointment',
        error: error.message
      };
    }
  }

  /**
   * Get business hours for a specific date
   * @param {number} businessId - Business ID
   * @param {string} date - Date in YYYY-MM-DD format
   * @returns {Promise<Object>} Business hours information
   */
  async getBusinessHours(businessId, date) {
    try {
      // Get cached business data
      const businessContext = await this.getBusinessContextFromCache(businessId);
      
      if (!businessContext?.operating_hours) {
        return {
          isOpen: false,
          message: 'Business hours not configured'
        };
      }

      const operatingHours = typeof businessContext.operating_hours === 'string' 
        ? JSON.parse(businessContext.operating_hours) 
        : businessContext.operating_hours;

      // Get day of week
      const targetDate = new Date(date);
      const dayOfWeek = targetDate.getDay();
      const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
      const dayName = dayNames[dayOfWeek];

      const dayHours = operatingHours[dayName];
      
      if (!dayHours || !dayHours.isOpen) {
        return {
          isOpen: false,
          message: `Business is closed on ${dayName}`,
          dayName
        };
      }

      return {
        isOpen: true,
        dayName,
        openTime: dayHours.openTime,
        closeTime: dayHours.closeTime
      };

    } catch (error) {
      console.error('❌ Error getting business hours:', error);
      return {
        isOpen: false,
        message: 'Unable to check business hours'
      };
    }
  }

  /**
   * Calculate total duration for multiple services
   * @param {Array} serviceIds - Array of service IDs
   * @returns {Promise<number>} Total duration in minutes
   */
  async calculateTotalDuration(serviceIds) {
    try {
      const services = await prisma.business_custom_service.findMany({
        where: {
          id: { in: serviceIds }
        },
        select: {
          duration: true
        }
      });

      return services.reduce((total, service) => total + (service.duration || 60), 0);
    } catch (error) {
      console.error('❌ Error calculating duration:', error);
      return serviceIds.length * 60; // Default 60 minutes per service
    }
  }

  /**
   * Get available time slots for a specific technician
   * @param {number} businessId - Business ID
   * @param {number} technicianId - Technician ID
   * @param {string} date - Date in YYYY-MM-DD format
   * @param {Object} businessHours - Business operating hours
   * @param {number} duration - Total service duration
   * @returns {Promise<Array>} Available time slots
   */
  async getTechnicianAvailableSlots(businessId, technicianId, date, businessHours, duration) {
    try {
      // Convert business hours to minutes
      const [openHour, openMin] = businessHours.openTime.split(':').map(Number);
      const [closeHour, closeMin] = businessHours.closeTime.split(':').map(Number);
      const businessOpenMinutes = openHour * 60 + openMin;
      const businessCloseMinutes = closeHour * 60 + closeMin;

      // Get blocked times
      const blockedTimes = await this.getTechnicianBlockedTimes(businessId, technicianId, date);
      
      // Get existing appointments
      const existingAppointments = await this.getTechnicianAppointments(businessId, technicianId, date);

      // Generate possible slots
      const allSlots = [];
      for (let time = businessOpenMinutes; time < businessCloseMinutes - duration; time += this.SLOT_INTERVAL_MINUTES) {
        allSlots.push(time);
      }

      // Filter available slots
      const availableSlots = allSlots.filter(slot => {
        return this.isSlotAvailable(slot, duration, blockedTimes, existingAppointments);
      });

      return availableSlots.map(slot => ({
        technicianId,
        startTimeMinutes: slot,
        startTime: this.minutesToTime(slot),
        endTime: this.minutesToTime(slot + duration),
        durationMinutes: duration
      }));

    } catch (error) {
      console.error(`❌ Error getting slots for technician ${technicianId}:`, error);
      return [];
    }
  }

  /**
   * Rank time slots based on preferences and workload
   * @param {Array} technicianSlots - Available slots per technician
   * @param {Array} technicians - Technician information
   * @param {string} date - Target date
   * @param {string} preferredTime - Time preference
   * @param {number} duration - Service duration
   * @returns {Promise<Array>} Ranked time slots
   */
  async rankTimeSlots(technicianSlots, technicians, date, preferredTime, duration) {
    try {
      const allSlots = [];
      
      // Flatten all slots and add technician info
      technicianSlots.forEach((slots, index) => {
        const technician = technicians[index];
        slots.forEach(slot => {
          allSlots.push({
            ...slot,
            technicianName: technician.name,
            score: 0 // Will be calculated
          });
        });
      });

      // Calculate workload scores for each technician
      const workloadScores = await this.calculateTechnicianWorkload(
        technicians.map(t => t.id),
        date
      );

      // Score and rank slots
      const scoredSlots = allSlots.map(slot => {
        let score = 0;

        // Time preference scoring
        const timeScore = this.calculateTimePreferenceScore(slot.startTimeMinutes, preferredTime);
        score += timeScore;

        // Workload scoring (prefer less busy technicians)
        const workloadScore = (100 - (workloadScores[slot.technicianId] || 0)) / 10;
        score += workloadScore;

        // Earlier times get slight bonus
        const earlinessScore = (24 * 60 - slot.startTimeMinutes) / 100;
        score += earlinessScore;

        return {
          ...slot,
          score,
          workloadPercentage: workloadScores[slot.technicianId] || 0
        };
      });

      // Sort by score (higher is better)
      return scoredSlots.sort((a, b) => b.score - a.score);

    } catch (error) {
      console.error('❌ Error ranking time slots:', error);
      return [];
    }
  }

  /**
   * Chia-Turn ranking: deduplicate time slots across technicians and rank by
   * proximity to preferred time. No technician is locked in — assignment is
   * deferred to service start via ChiaTurnEngine.assignNext().
   */
  rankTimeSlotsChiaTurn(technicianSlots, date, preferredTime, duration) {
    const allSlots = [];

    technicianSlots.forEach((slots) => {
      slots.forEach(slot => {
        const exists = allSlots.find(s => s.startTime === slot.startTime);
        if (!exists) {
          allSlots.push({
            startTime: slot.startTime,
            endTime: slot.endTime || this.addMinutesToTime(slot.startTime, duration),
            date: date,
            technicianId: null,
            technicianName: 'Assigned at service start',
            isChiaTurnDeferred: true
          });
        }
      });
    });

    if (preferredTime && preferredTime !== 'any') {
      if (preferredTime.includes(':')) {
        const prefMinutes = this.timeToMinutes(preferredTime);
        allSlots.sort((a, b) => {
          const distA = Math.abs(this.timeToMinutes(a.startTime) - prefMinutes);
          const distB = Math.abs(this.timeToMinutes(b.startTime) - prefMinutes);
          return distA - distB;
        });
      } else {
        allSlots.sort((a, b) => {
          const scoreA = this.calculateTimePreferenceScore(this.timeToMinutes(a.startTime), preferredTime);
          const scoreB = this.calculateTimePreferenceScore(this.timeToMinutes(b.startTime), preferredTime);
          return scoreB - scoreA;
        });
      }
    }

    return allSlots.slice(0, this.MAX_RECOMMENDED_SLOTS);
  }

  timeToMinutes(timeString) {
    const [hours, minutes] = timeString.split(':').map(Number);
    return hours * 60 + (minutes || 0);
  }

  /**
   * Calculate time preference score
   * @param {number} slotMinutes - Slot time in minutes
   * @param {string} preference - Time preference
   * @returns {number} Preference score
   */
  calculateTimePreferenceScore(slotMinutes, preference) {
    const slotHour = Math.floor(slotMinutes / 60);
    
    switch (preference.toLowerCase()) {
      case 'morning':
        return slotHour >= 8 && slotHour < 12 ? 50 : 0;
      case 'afternoon':
        return slotHour >= 12 && slotHour < 17 ? 50 : 0;
      case 'evening':
        return slotHour >= 17 && slotHour < 21 ? 50 : 0;
      case 'any':
      default:
        return 25; // Neutral score
    }
  }

  /**
   * Calculate technician workload for the day
   * @param {Array} technicianIds - Array of technician IDs
   * @param {string} date - Target date
   * @returns {Promise<Object>} Workload percentages by technician ID
   */
  async calculateTechnicianWorkload(technicianIds, date) {
    try {
      const workload = {};
      
      for (const technicianId of technicianIds) {
        // Get all appointments for this technician on this date
        const appointments = await prisma.appointment_service.findMany({
          where: {
            technician_id: technicianId,
            appointment: {
              scheduled_date: new Date(date),
              status: { in: ['pending', 'confirmed', 'checked_in'] }
            }
          },
          select: {
            duration_minutes: true
          }
        });

        const totalBookedMinutes = appointments.reduce((sum, apt) => sum + (apt.duration_minutes || 60), 0);
        const workDayMinutes = 8 * 60; // Assume 8-hour workday
        const workloadPercentage = Math.min(100, (totalBookedMinutes / workDayMinutes) * 100);
        
        workload[technicianId] = Math.round(workloadPercentage);
      }

      return workload;
    } catch (error) {
      console.error('❌ Error calculating workload:', error);
      return {};
    }
  }

  // Helper methods for time calculations and data access
  
  parsePreferredDate(preferredDate) {
    const today = new Date();
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    switch (preferredDate.toLowerCase()) {
      case 'today':
        return today.toISOString().split('T')[0];
      case 'tomorrow':
        return tomorrow.toISOString().split('T')[0];
      default:
        return preferredDate; // Assume it's already in YYYY-MM-DD format
    }
  }

  minutesToTime(minutes) {
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    return `${hours.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:00`;
  }

  addMinutesToTime(timeString, minutesToAdd) {
    const [hours, minutes] = timeString.split(':').map(Number);
    const totalMinutes = hours * 60 + minutes + minutesToAdd;
    return this.minutesToTime(totalMinutes);
  }

  async getBusinessContextFromCache(businessId) {
    try {
      const cacheKey = `business_context:${businessId}`;
      const cachedData = await this.redis.get(cacheKey);
      return cachedData ? JSON.parse(cachedData) : null;
    } catch (error) {
      console.error('❌ Error getting business context from cache:', error);
      return null;
    }
  }

  async getTechnicianBlockedTimes(businessId, technicianId, date) {
    try {
      const targetDate = new Date(date);
      const blockedTimes = await prisma.technician_block_time.findMany({
        where: {
          technician_id: technicianId,
          status: 'active',
          start_date: { lte: targetDate },
          OR: [
            { end_date: null }, // No end date means ongoing
            { end_date: { gte: targetDate } }
          ]
        },
        select: {
          start_time: true,
          end_time: true,
          title: true,
          accept_booking: true,
          is_all_day: true
        }
      });

      return blockedTimes.map(block => {
        // Handle all-day blocks
        if (block.is_all_day) {
          return {
            startTime: 0, // Start of day
            endTime: 24 * 60, // End of day
            reason: block.title,
            acceptBooking: block.accept_booking
          };
        }
        
        // Handle time-specific blocks
        if (block.start_time && block.end_time) {
          const [startHour, startMin] = block.start_time.split(':').map(Number);
          const [endHour, endMin] = block.end_time.split(':').map(Number);
          return {
            startTime: startHour * 60 + startMin,
            endTime: endHour * 60 + endMin,
            reason: block.title,
            acceptBooking: block.accept_booking
          };
        }
        
        // Skip blocks without time information
        return null;
      }).filter(block => block !== null);
    } catch (error) {
      console.error('❌ Error getting blocked times:', error);
      return [];
    }
  }

  async getTechnicianAppointments(businessId, technicianId, date) {
    try {
      const appointments = await prisma.appointment_service.findMany({
        where: {
          technician_id: technicianId,
          appointment: {
            scheduled_date: new Date(date),
            status: { in: ['pending', 'confirmed', 'checked_in'] }
          }
        },
        select: {
          service_start_time: true,
          service_end_time: true,
          duration_minutes: true
        }
      });

      return appointments.map(apt => {
        const [startHour, startMin] = apt.service_start_time.split(':').map(Number);
        const [endHour, endMin] = apt.service_end_time.split(':').map(Number);
        return {
          startTime: startHour * 60 + startMin,
          endTime: endHour * 60 + endMin
        };
      });
    } catch (error) {
      console.error('❌ Error getting technician appointments:', error);
      return [];
    }
  }

  isSlotAvailable(slotStart, duration, blockedTimes, appointments) {
    const slotEnd = slotStart + duration + this.APPOINTMENT_BUFFER_MINUTES;

    // Check blocked times
    for (const blocked of blockedTimes) {
      if (blocked.acceptBooking !== 'online' && slotStart < blocked.endTime && slotEnd > blocked.startTime) {
        return false;
      }
    }

    // Check existing appointments
    for (const appointment of appointments) {
      if (slotStart < appointment.endTime && slotEnd > appointment.startTime) {
        return false;
      }
    }

    return true;
  }

  async getServiceDetails(serviceIds) {
    try {
      const services = await prisma.business_custom_service.findMany({
        where: {
          id: { in: serviceIds }
        },
        select: {
          id: true,
          name: true,
          description: true,
          advertised_price: true,
          duration: true
        }
      });

      return services.map(service => ({
        id: service.id,
        name: service.name,
        description: service.description,
        price: parseFloat(service.advertised_price),
        duration: service.duration || 60
      }));
    } catch (error) {
      console.error('❌ Error getting service details:', error);
      return [];
    }
  }

  async validateTimeSlotAvailability(businessId, technicianId, date, startTime, serviceIds) {
    try {
      const duration = await this.calculateTotalDuration(serviceIds);
      const businessHours = await this.getBusinessHours(businessId, date);
      
      if (!businessHours.isOpen) {
        return { available: false, reason: 'Business is closed' };
      }

      const slots = await this.getTechnicianAvailableSlots(businessId, technicianId, date, businessHours, duration);
      const isAvailable = slots.some(slot => slot.startTime === startTime);
      
      return { 
        available: isAvailable, 
        reason: isAvailable ? null : 'Time slot no longer available' 
      };
    } catch (error) {
      return { available: false, reason: 'Unable to validate availability' };
    }
  }

  async getAlternativeDates(businessId, daysToCheck = 7) {
    const alternatives = [];
    const today = new Date();
    
    for (let i = 1; i <= daysToCheck; i++) {
      const checkDate = new Date(today);
      checkDate.setDate(today.getDate() + i);
      const dateString = checkDate.toISOString().split('T')[0];
      
      const businessHours = await this.getBusinessHours(businessId, dateString);
      if (businessHours.isOpen) {
        alternatives.push({
          date: dateString,
          dayName: businessHours.dayName,
          hours: `${businessHours.openTime} - ${businessHours.closeTime}`
        });
      }
    }
    
    return alternatives;
  }

  async getAlternativeSlots(businessId, serviceIds, originalDate, count = 3) {
    const alternatives = [];
    const today = new Date();
    
    for (let i = 1; i <= 7 && alternatives.length < count; i++) {
      const checkDate = new Date(today);
      checkDate.setDate(today.getDate() + i);
      const dateString = checkDate.toISOString().split('T')[0];
      
      if (dateString === originalDate) continue;
      
      const slots = await this.getRecommendedTimeSlots(businessId, serviceIds, dateString, 'any');
      if (slots.recommendedSlots.length > 0) {
        alternatives.push({
          date: dateString,
          slots: slots.recommendedSlots.slice(0, 2)
        });
      }
    }
    
    return alternatives;
  }
}

module.exports = AIAppointmentBookingService; 