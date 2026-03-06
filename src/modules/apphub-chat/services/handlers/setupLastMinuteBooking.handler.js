const prisma = require('../../../../config/database');

async function handle(session, message, analysis) {
  const subStep = session.state.subStep;
  const fields = analysis?.extractedFields || {};

  if (session.flags.lastMinuteBookingSet) {
    return {
      responseTpl: { action: 'last_minute_already_set', data: {} },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
    };
  }

  // Entry: check if message already carries a decision + hours
  if (!subStep || subStep === 'lastminute:entry') {
    const affirm = analysis.confirmed || /accept|yes|nhận|có nhận|same.?day|cùng ngày/i.test(message);
    if (affirm) {
      const hours = fields.lastMinuteHours || _extractNumber(message);
      if (hours && hours > 0) {
        await _save(session.businessId, true, hours);
        return {
          responseTpl: { action: 'last_minute_saved', data: { enabled: true, hours } },
          stateUpdates: { activeIntent: 'SETUP_LAST_MINUTE_BOOKING', subStep: 'lastminute:done', phase: 'IDLE', awaitingField: null, awaitingType: null },
          flagUpdates: { lastMinuteBookingSet: true },
        };
      }
      return {
        responseTpl: { action: 'ask_last_minute_hours', data: {} },
        stateUpdates: { activeIntent: 'SETUP_LAST_MINUTE_BOOKING', subStep: 'lastminute:ask_hours', phase: 'AWAITING_RESPONSE', awaitingField: 'lastMinuteHours', awaitingType: 'number' },
      };
    }
    return {
      responseTpl: { action: 'ask_last_minute_toggle', data: {} },
      stateUpdates: { activeIntent: 'SETUP_LAST_MINUTE_BOOKING', subStep: 'lastminute:ask_toggle', phase: 'AWAITING_RESPONSE', awaitingField: 'lastMinuteToggle', awaitingType: 'confirm' },
    };
  }

  if (subStep === 'lastminute:ask_toggle') {
    if (analysis.declined) {
      return {
        responseTpl: { action: 'last_minute_saved', data: { enabled: false } },
        stateUpdates: { subStep: 'lastminute:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { lastMinuteBookingSet: true },
      };
    }
    if (analysis.confirmed) {
      // If hours were also provided
      const hours = fields.lastMinuteHours || _extractNumber(message);
      if (hours && hours > 0) {
        await _save(session.businessId, true, hours);
        return {
          responseTpl: { action: 'last_minute_saved', data: { enabled: true, hours } },
          stateUpdates: { subStep: 'lastminute:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
          flagUpdates: { lastMinuteBookingSet: true },
        };
      }
      return {
        responseTpl: { action: 'ask_last_minute_hours', data: {} },
        stateUpdates: { subStep: 'lastminute:ask_hours', phase: 'AWAITING_RESPONSE', awaitingField: 'lastMinuteHours', awaitingType: 'number' },
      };
    }
    return {
      responseTpl: { action: 'ask_last_minute_toggle', data: {} },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'lastMinuteToggle', awaitingType: 'confirm' },
    };
  }

  if (subStep === 'lastminute:ask_hours') {
    const hours = fields.lastMinuteHours || _extractNumber(message) || 2;
    await _save(session.businessId, true, hours);
    return {
      responseTpl: { action: 'last_minute_saved', data: { enabled: true, hours } },
      stateUpdates: { subStep: 'lastminute:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      flagUpdates: { lastMinuteBookingSet: true },
    };
  }

  return {
    responseTpl: { action: 'ask_last_minute_toggle', data: {} },
    stateUpdates: { activeIntent: 'SETUP_LAST_MINUTE_BOOKING', subStep: 'lastminute:ask_toggle', phase: 'AWAITING_RESPONSE', awaitingField: 'lastMinuteToggle', awaitingType: 'confirm' },
  };
}

function _extractNumber(text) {
  const match = String(text).match(/\d+/);
  return match ? parseInt(match[0]) : null;
}

async function _save(businessId, enabled, hours) {
  if (!businessId) return;
  try {
    const data = { allows_last_minute_booking: enabled };
    if (hours) data.last_minute_booking_hours = hours;
    await prisma.new_business.update({ where: { id: Number(businessId) }, data });
  } catch (err) {
    console.error('[AppHub:SetupLastMinute] DB update failed:', err.message);
  }
}

module.exports = { handle };
