const cron = require('node-cron');
const prisma = require('../config/database');
const TimezoneService = require('../utils/timezoneService');
const twilioService = require('../utils/twilioService');
const { redis } = require('../config/redis');

/**
 * Appointment SMS Reminder Scheduler
 *
 * Sends SMS reminders to customers approximately 2.5 hours (150 minutes)
 * before their appointment start time, using each business's timezone.
 *
 * Schedule: Every 5 minutes
 * - Finds confirmed appointments starting ~150 minutes from now
 * - Sends reminder SMS once per appointment (deduped via Redis)
 */
class AppointmentSMSReminderScheduler {
  constructor() {
    this.isRunning = false;
    this.cronExpression = '*/5 * * * *';
    this.lastRun = null;
    this.stats = {
      checkedAppointments: 0,
      remindersSent: 0,
      skippedNoPhone: 0,
      skippedAlreadySent: 0,
      errors: 0
    };
  }

  init() {
    const environment = process.env.NODE_ENV || 'development';
    console.log('📱 Initializing Appointment SMS Reminder Scheduler');
    console.log(`⏰ Schedule: ${this.cronExpression} (Every 5 minutes)`);
    console.log(`🌍 Environment: ${environment}`);

    if (environment === 'development') {
      console.log('🔄 Development mode: Running SMS reminder check once on startup');
      this.runReminderScan('startup').catch(err => console.error('Startup SMS reminder scan failed:', err));
    }

    this.start();
  }

  start() {
    cron.schedule(this.cronExpression, async () => {
      if (this.isRunning) {
        console.log('⏳ Appointment SMS reminder scheduler already running, skipping...');
        return;
      }
      await this.runReminderScan('scheduled');
    });
    console.log('✅ Appointment SMS Reminder Scheduler started successfully');
  }

  async runReminderScan(triggerType = 'scheduled') {
    const runStartedAt = new Date();
    this.isRunning = true;

    const windowLowerMinutes = 145; // inclusive (2.5 hours - 5 min)
    const windowUpperMinutes = 155; // exclusive (2.5 hours + 5 min)

    try {
      const now = new Date();
      const startDate = new Date(now);
      startDate.setDate(startDate.getDate() - 1);
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date(now);
      endDate.setDate(endDate.getDate() + 1);
      endDate.setHours(23, 59, 59, 999);

      // Fetch confirmed appointments with necessary relations
      const appointments = await prisma.appointment.findMany({
        where: {
          status: 'confirmed',
          scheduled_date: { gte: startDate, lte: endDate }
        },
        include: {
          business: {
            select: {
              id: true,
              name: true,
              timezone: true,
              address: true,
              phone_number: true
            }
          },
          participants: {
            select: {
              id: true,
              user_id: true,
              guest_name: true,
              guest_phone: true
            }
          }
        },
        orderBy: { scheduled_date: 'asc' }
      });

      let checked = 0;
      let sent = 0;
      let skippedNoPhone = 0;
      let skippedAlreadySent = 0;

      for (const appt of appointments) {
        try {
          checked++;

          // Dedup key to ensure single SMS reminder per appointment
          const dedupKey = `appointment:reminder_sms_sent:${appt.id}`;
          const already = await redis.get(dedupKey);
          if (already) {
            skippedAlreadySent++;
            continue;
          }

          const businessTz = appt.business?.timezone || 'America/New_York';
          const apptDateStr = new Date(appt.scheduled_date).toISOString().split('T')[0];
          const serverStart = TimezoneService.convertAppointmentTimeToServer(
            apptDateStr,
            appt.start_time,
            businessTz
          );

          const minutesUntilStart = (serverStart.getTime() - now.getTime()) / 60000;
          if (minutesUntilStart < windowLowerMinutes || minutesUntilStart >= windowUpperMinutes) {
            continue; // Not within the 2.5-hour window
          }

          // Determine recipient phone and display name (primary participant) - only send to pending reconfirmation
          const primaryParticipant = appt.participants[0];
          
          // Skip if participant already reconfirmed or marked unsure
          if (primaryParticipant?.reminder_confirmation_status && 
              primaryParticipant.reminder_confirmation_status !== 'pending_reconfirmation') {
            continue;
          }
          
          let recipientPhone = primaryParticipant?.guest_phone || null;
          let recipientName = primaryParticipant?.guest_name || 'Valued Customer';

          // If participant is a registered user, fetch their details
          if (primaryParticipant?.user_id) {
            const user = await prisma.user.findUnique({
              where: { id: primaryParticipant.user_id },
              select: { phoneNumber: true, firstName: true, lastName: true }
            });
            
            // Use user's phone if no guest phone
            if (!recipientPhone && user?.phoneNumber) {
              recipientPhone = user.phoneNumber;
            }
            
            // Use user's name if no guest name
            if (!recipientName || recipientName === 'Valued Customer') {
              if (user?.firstName || user?.lastName) {
                recipientName = `${user.firstName || ''} ${user.lastName || ''}`.trim() || recipientName;
              }
            }
          }

          if (!recipientPhone) {
            skippedNoPhone++;
            continue;
          }

          // Format date/time in business timezone for SMS content
          const businessStart = TimezoneService.convertServerTimeToBusinessTime(serverStart, businessTz);
          const dateStr = businessStart.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
          const timeStr = businessStart.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });

          // Build SMS message
          const businessName = appt.business?.name || 'Our Business';
          const address = appt.business?.address || '';
          const businessPhone = appt.business?.phone_number || '';

          const paymentNote = appt.pay_at_venue ? ' If paying at the venue, please bring your card.' : '';

          const firstName = recipientName.split(' ')[0];
          const message = `Hi ${firstName} 👋\n\n` +
            `Just a reminder your appointment at ${businessName} is today at ${timeStr}.\n\n` +
            `Ref: #${appt.id}\n\n` +
            `Please arrive about 10 minutes early.${paymentNote}\n\n` +
            `Reply YES to confirm or CANCEL if you need to modify your booking.` +
            `${businessPhone ? `\n\nQuestions? Call ${businessPhone}` : ''}`;

          // Send SMS using Twilio
          const fromNumber = await this.getBusinessTwilioPhone(appt.business?.id);
          const sender = fromNumber || process.env.VIETLIST_PHONE_NUMBER || '4079743906';
          const to = recipientPhone;

          const result = await twilioService.safeSend({
            body: message,
            from: sender,
            to
          }, {
            context: 'appointment_reminder',
            businessId: appt.business?.id
          });

          // Check if message was blocked
          if (result.blocked) {
            console.log(`⏭️ SMS reminder blocked for appointment ${appt.id}: ${result.reason || 'Message blocked'}`);
            continue;
          }

          // Update participant's reminder_sent_at timestamp
          await prisma.appointment_participant.update({
            where: { id: primaryParticipant.id },
            data: { reminder_sent_at: new Date() }
          });

          // Mark as sent (14 days TTL)
          await redis.setex(dedupKey, 14 * 24 * 60 * 60, '1');
          sent++;

          console.log(`✅ SMS reminder sent for appointment ${appt.id}: ${result.sid}`);

          // Send reminder to business owner
          try {
            const businessPhone = appt.business?.business_phone_number;
            if (businessPhone) {
              const businessMessage = `🏢 ${businessName}: Appointment reminder\n\n` +
                `📅 Date: ${dateStr}\n` +
                `🕐 Time: ${timeStr}\n` +
                `👤 Customer: ${recipientName}\n` +
                `📋 Appointment #${appt.id} starts in ~2.5 hours\n\n` +
                `${address ? `Address: ${address}\n` : ''}` +
                `Please ensure readiness for the appointment.`;

              const businessFromNumber = process.env.VIETLIST_PHONE_NUMBER || '4079743906';
              await twilioService.safeSend({
                body: businessMessage,
                from: businessFromNumber,
                to: businessPhone
              }, {
                context: 'appointment_reminder',
                businessId: appt.business?.id
              });
              
              console.log(`✅ Business reminder sent for appointment ${appt.id}`);
            }
          } catch (businessErr) {
            console.error(`❌ Error sending business reminder for appointment ${appt.id}:`, businessErr);
          }

          // Send push notification to salon owner for appointment reminder
          try {
            const pushNotification = require('../services/pushNotification.service');
            const notificationMessages = require('../services/notificationMessages');
            
            const message = notificationMessages.get('APPOINTMENT_REMINDER', 'en', {
              customerName: recipientName,
              minutes: '150'
            });

            await pushNotification.sendToBusinessOwner({
              businessId: appt.business?.id,
              title: message.title,
              body: message.body,
              data: {
                type: 'appointment_reminder',
                appointmentId: appt.id,
                businessId: appt.business?.id,
                timestamp: new Date().toISOString()
              }
            });
            console.log(`✅ Push notification reminder sent for appointment ${appt.id}`);
          } catch (pushErr) {
            console.error(`❌ Error sending push notification reminder for appointment ${appt.id}:`, pushErr);
          }

          // Send reminder to assigned technicians
          try {
            // Fetch appointment services with technician details
            const appointmentServices = await prisma.appointment_service.findMany({
              where: { appointment_id: appt.id },
              include: {
                technician: {
                  select: {
                    id: true,
                    full_name: true,
                    phone_number: true
                  }
                },
                service: {
                  select: { name: true }
                }
              }
            });

            const technicianMap = new Map();
            appointmentServices.forEach(svc => {
              if (svc.technician) {
                if (!technicianMap.has(svc.technician.id)) {
                  technicianMap.set(svc.technician.id, {
                    ...svc.technician,
                    services: []
                  });
                }
                technicianMap.get(svc.technician.id).services.push(svc.service.name);
              }
            });

            for (const [techId, techData] of technicianMap.entries()) {
              if (!techData.phone_number) continue;

              const serviceNames = [...new Set(techData.services)].join(', ');
              const techMessage = `👋 Hi ${techData.full_name}!\n\n` +
                `Reminder: Appointment in ~2.5 hours\n\n` +
                `🏢 ${businessName}\n` +
                `📅 Date: ${dateStr}\n` +
                `🕐 Time: ${timeStr}\n` +
                `💼 Your services: ${serviceNames}\n` +
                `👤 Customer: ${recipientName}\n\n` +
                `${address ? `Address: ${address}\n` : ''}` +
                `Please be ready for appointment #${appt.id}.`;

              const techFromNumber = await this.getBusinessTwilioPhone(appt.business?.id);
              const techSender = techFromNumber || process.env.VIETLIST_PHONE_NUMBER || '4079743906';

              await twilioService.safeSend({
                body: techMessage,
                from: techSender,
                to: techData.phone_number
              }, {
                context: 'appointment_reminder',
                businessId: appt.business?.id
              });

              console.log(`✅ Technician reminder sent to ${techData.full_name} for appointment ${appt.id}`);
            }
          } catch (techErr) {
            console.error(`❌ Error sending technician reminders for appointment ${appt.id}:`, techErr);
          }

        } catch (err) {
          console.error(`❌ Error processing SMS reminder for appointment ${appt.id}:`, err);
          this.stats.errors++;
        }
      }

      this.stats.checkedAppointments += checked;
      this.stats.remindersSent += sent;
      this.stats.skippedNoPhone += skippedNoPhone;
      this.stats.skippedAlreadySent += skippedAlreadySent;
      this.lastRun = new Date();

      console.log(`📱 Appointment SMS Reminder Scan: checked=${checked}, sent=${sent}, skipped_no_phone=${skippedNoPhone}, skipped_already_sent=${skippedAlreadySent}`);

    } catch (error) {
      console.error('❌ Fatal error in appointment SMS reminder scheduler:', error);
      this.stats.errors++;
    } finally {
      this.isRunning = false;
    }
  }

  async getBusinessTwilioPhone(businessId) {
    try {
      if (!businessId) return null;
      const phone = await prisma.business_twilio_phone.findFirst({
        where: {
          business_id: businessId,
          is_active: true,
          is_verified: true
        },
        select: { twilio_phone_number: true }
      });
      return phone?.twilio_phone_number || null;
    } catch (error) {
      console.error('❌ Error fetching business Twilio phone:', error);
      return null;
    }
  }

  getStatus() {
    return {
      isRunning: this.isRunning,
      cronExpression: this.cronExpression,
      lastRun: this.lastRun,
      stats: this.stats
    };
  }
}

module.exports = AppointmentSMSReminderScheduler;





