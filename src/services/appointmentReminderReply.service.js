const prisma = require('../config/database');

/**
 * Appointment Reminder Reply Service
 * 
 * Handles SMS replies to appointment reminders where participants confirm
 * their attendance by replying with:
 * - "1" or "YES" to confirm they're coming (reconfirmed)
 * - "2" or "CANCEL" if they need to modify their booking
 */
class AppointmentReminderReplyService {
  /**
   * Handle incoming SMS reply from participant
   * @param {string} fromNumber - Phone number that sent the reply (customer)
   * @param {string} toNumber - Phone number that received the reply (business Twilio number)
   * @param {string} messageBody - The SMS message body
   * @returns {Promise<Object>} Result with confirmation message
   */
  async handleSMSReply(fromNumber, toNumber, messageBody) {
    try {
      console.log(`📱 Processing SMS reply:`);
      console.log(`   From (customer): ${fromNumber}`);
      console.log(`   To (business): ${toNumber}`);
      console.log(`   Message: "${messageBody}"`);
      
      // Normalize the phone numbers (remove +1, spaces, dashes)
      const normalizedFromPhone = this.normalizePhoneNumber(fromNumber);
      const normalizedToPhone = this.normalizePhoneNumber(toNumber);
      
      // Step 1: Find which business owns this Twilio phone number
      const twilioPhone = await prisma.business_twilio_phone.findUnique({
        where: {
          twilio_phone_number: normalizedToPhone
        },
        select: {
          business_id: true,
          business: {
            select: {
              name: true
            }
          }
        }
      });

      if (!twilioPhone) {
        console.log(`⚠️ No business found for Twilio number ${normalizedToPhone}`);
        return {
          success: false,
          message: "Thank you for your message. Please contact the business directly if you have questions.",
          participant: null
        };
      }

      console.log(`✅ Found business: ${twilioPhone.business.name} (ID: ${twilioPhone.business_id})`);
      
      // Parse the reply
      const trimmedBody = messageBody.trim();
      const upperBody = trimmedBody.toUpperCase();
      let newStatus = null;
      let confirmationMessage = null;
      
      if (trimmedBody === '1' || upperBody === 'YES') {
        newStatus = 'reconfirmed';
        confirmationMessage = "✅ Great! You're confirmed for your appointment. We look forward to seeing you!";
      } else if (trimmedBody === '2' || upperBody === 'CANCEL') {
        newStatus = 'unsure';
        confirmationMessage = "📋 Got it. We've noted your request. Someone from our team will reach out shortly to help you modify your booking.";
      } else {
        // Invalid reply
        return {
          success: false,
          message: "Reply YES to confirm or CANCEL if you need to modify your booking.",
          participant: null
        };
      }
      
      // Step 2: Find users with this phone number to check registered users
      const usersWithPhone = await prisma.user.findMany({
        where: {
          phoneNumber: normalizedFromPhone
        },
        select: { id: true }
      });
      
      const userIds = usersWithPhone.map(u => u.id);
      
      // Step 3: Find the participant with a recent reminder sent (within last 24 hours)
      // for THIS SPECIFIC BUSINESS
      const cutoffTime = new Date();
      cutoffTime.setHours(cutoffTime.getHours() - 24);
      
      const participant = await prisma.appointment_participant.findFirst({
        where: {
          OR: [
            // Guest participants with matching phone
            { guest_phone: normalizedFromPhone },
            { guest_phone: fromNumber },
            // Registered user participants
            ...(userIds.length > 0 ? [{ user_id: { in: userIds } }] : [])
          ],
          appointment: {
            business_id: twilioPhone.business_id,  // Filter by the specific business!
            status: 'confirmed'
          },
          reminder_sent_at: {
            gte: cutoffTime,
            not: null
          },
          reminder_confirmation_status: 'pending_reconfirmation'
        },
        include: {
          appointment: {
            select: {
              id: true,
              scheduled_date: true,
              start_time: true,
              status: true,
              business: {
                select: {
                  id: true,
                  name: true
                }
              }
            }
          }
        },
        orderBy: {
          reminder_sent_at: 'desc'
        }
      });
      
      if (!participant) {
        console.log(`⚠️ No recent reminder found for phone: ${normalizedFromPhone} at business ${twilioPhone.business.name}`);
        return {
          success: false,
          message: "We couldn't find a recent appointment reminder for this number. Please call us if you need assistance.",
          participant: null
        };
      }
      
      // Update the participant's confirmation status
      const updatedParticipant = await prisma.appointment_participant.update({
        where: { id: participant.id },
        data: {
          reminder_confirmation_status: newStatus,
          updated_at: new Date()
        }
      });
      
      console.log(`✅ Updated participant ${participant.id} status to: ${newStatus}`);
      console.log(`   Appointment: #${participant.appointment.id} at ${participant.appointment.business.name}`);
      
      return {
        success: true,
        message: confirmationMessage,
        participant: {
          id: updatedParticipant.id,
          appointmentId: participant.appointment.id,
          businessName: participant.appointment.business.name,
          status: newStatus,
          scheduledDate: participant.appointment.scheduled_date,
          startTime: participant.appointment.start_time
        }
      };
      
    } catch (error) {
      console.error('❌ Error handling SMS reply:', error);
      throw error;
    }
  }
  
  /**
   * Normalize phone number to match database format
   * Removes +1, spaces, dashes, and parentheses
   * @param {string} phoneNumber 
   * @returns {string}
   */
  normalizePhoneNumber(phoneNumber) {
    if (!phoneNumber) return '';
    
    // Remove +1, spaces, dashes, parentheses
    let normalized = phoneNumber.replace(/[\s\-\(\)\+]/g, '');
    
    // Remove leading 1 if it's an 11-digit US number
    if (normalized.length === 11 && normalized.startsWith('1')) {
      normalized = normalized.substring(1);
    }
    
    return normalized;
  }
}

module.exports = new AppointmentReminderReplyService();


