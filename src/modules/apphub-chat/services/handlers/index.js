const greetingHandler = require('./greeting.handler');
const whatsNextHandler = require('./whatsNext.handler');
const setupProfileHandler = require('./setupProfile.handler');
const setupServicesHandler = require('./setupServices.handler');
const setupHoursHandler = require('./setupHours.handler');
const retentionHelpHandler = require('./retentionHelp.handler');
const slowDaysHandler = require('./slowDays.handler');
const googleSuggestionHandler = require('./googleSuggestion.handler');
const setupWalkinHandler = require('./setupWalkin.handler');
const setupEmailHandler = require('./setupEmail.handler');
const setupLogoHandler = require('./setupLogo.handler');
const setupAddressHandler = require('./setupAddress.handler');
const setupOperatingSinceHandler = require('./setupOperatingSince.handler');
const setupDescriptionHandler = require('./setupDescription.handler');
const setupLastMinuteBookingHandler = require('./setupLastMinuteBooking.handler');
const setupSocialHandler = require('./setupSocial.handler');
const setupTestimonialsHandler = require('./setupTestimonials.handler');
const setupRegistrationHandler = require('./setupRegistration.handler');
const setupTechnicianHandler = require('./setupTechnician.handler');
const statusCheckHandler = require('./statusCheck.handler');
const analyticsRouteHandler = require('./analyticsRoute.handler');
const taskActionHandler = require('./taskAction.handler');
const scannerTaskHandler = require('./scannerTask.handler');
const setupRotationHandler = require('./setupRotation.handler');
const manageShiftHandler = require('./manageShift.handler');

const handlers = {
  GREETING: greetingHandler,
  WHATS_NEXT: whatsNextHandler,
  SETUP_PROFILE: setupProfileHandler,
  SETUP_SERVICES: setupServicesHandler,
  SETUP_HOURS: setupHoursHandler,
  RETENTION_HELP: retentionHelpHandler,
  SLOW_DAYS: slowDaysHandler,
  GOOGLE_SUGGESTION: googleSuggestionHandler,
  SETUP_WALKIN: setupWalkinHandler,
  SETUP_EMAIL: setupEmailHandler,
  SETUP_LOGO: setupLogoHandler,
  SETUP_ADDRESS: setupAddressHandler,
  SETUP_OPERATING_SINCE: setupOperatingSinceHandler,
  SETUP_DESCRIPTION: setupDescriptionHandler,
  SETUP_LAST_MINUTE_BOOKING: setupLastMinuteBookingHandler,
  SETUP_SOCIAL: setupSocialHandler,
  SETUP_TESTIMONIALS: setupTestimonialsHandler,
  SETUP_REGISTRATION: setupRegistrationHandler,
  SETUP_TECHNICIAN: setupTechnicianHandler,
  STATUS_CHECK: statusCheckHandler,
  ANALYTICS_QUESTION: analyticsRouteHandler,
  TASK_ACTION: taskActionHandler,
  SCANNER_TASK: scannerTaskHandler,
  SETUP_ROTATION: setupRotationHandler,
  MANAGE_SHIFT: manageShiftHandler,
};

function getHandler(intent) {
  return handlers[intent] || null;
}

module.exports = { getHandler, handlers };
