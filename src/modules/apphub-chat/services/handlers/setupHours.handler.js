const prisma = require('../../../../config/database');
const { parseOperatingHours } = require('../fieldExtractor.service');

async function handle(session, message, analysis) {
  const snap = session.businessSnapshot;
  const subStep = session.state.subStep;
  const fields = analysis?.extractedFields || {};

  if (!snap.name || !snap.categoryId) {
    return {
      responseTpl: { action: 'needs_profile', data: {} },
      stateUpdates: { returnToIntent: 'SETUP_HOURS', phase: 'IDLE' },
    };
  }

  // If the LLM already extracted hours from this message, save immediately
  const parsedHours = fields._hoursParsed || (fields.hours ? await parseOperatingHours(fields.hours, session.businessId) : null);

  if (parsedHours && !parsedHours.raw) {
    await _updateBusinessHours(session.businessId, parsedHours);
    return {
      responseTpl: { action: 'hours_saved', data: {} },
      stateUpdates: { subStep: 'hours:done', previousSubStep: subStep, phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      flagUpdates: { hoursSet: true },
      snapshotUpdates: { operatingHours: parsedHours },
    };
  }

  // Sub-step: waiting for hours
  if (subStep === 'hours:ask_hours') {
    if (analysis.skipped) {
      return {
        responseTpl: { action: 'hours_saved', data: {} },
        stateUpdates: { subStep: 'hours:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      };
    }
    // If we got raw/unparseable hours, save as-is
    if (parsedHours?.raw || (analysis.isAnsweringQuestion && message.trim())) {
      const data = parsedHours?.raw ? { raw: parsedHours.raw } : { raw: message.trim() };
      await _updateBusinessHours(session.businessId, data);
      return {
        responseTpl: { action: 'hours_saved', data: {} },
        stateUpdates: { subStep: 'hours:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { hoursSet: true },
        snapshotUpdates: { operatingHours: data },
      };
    }
  }

  if (session.flags.hoursSet) {
    return {
      responseTpl: { action: 'hours_saved', data: {} },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
    };
  }

  return {
    responseTpl: { action: 'ask_hours', data: {} },
    stateUpdates: { activeIntent: 'SETUP_HOURS', subStep: 'hours:ask_hours', phase: 'AWAITING_RESPONSE', awaitingField: 'operatingHours', awaitingType: 'text' },
  };
}

async function _updateBusinessHours(businessId, hoursData) {
  if (!businessId) return;
  try {
    await prisma.new_business.update({ where: { id: Number(businessId) }, data: { operating_hours: hoursData } });
  } catch (err) {
    console.error('[AppHub:SetupHours] DB update failed:', err.message);
  }
}

module.exports = { handle };
