const prisma = require('../../../../config/database');

async function handle(session, message, analysis) {
  const subStep = session.state.subStep;
  const fields = analysis?.extractedFields || {};

  if (session.flags.operatingSinceSet) {
    return {
      responseTpl: { action: 'operating_since_already_set', data: {} },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
    };
  }

  const rawDate = fields.operatingSince || (subStep === 'since:ask' && analysis.isAnsweringQuestion ? message.trim() : null);

  if (rawDate) {
    const parsed = _parseDate(rawDate);
    if (parsed) {
      await _save(session.businessId, parsed);
      return {
        responseTpl: { action: 'operating_since_saved', data: { year: parsed.getFullYear() } },
        stateUpdates: { subStep: 'since:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { operatingSinceSet: true },
      };
    }
  }

  if (analysis.skipped) {
    return {
      responseTpl: { action: 'chitchat', data: {} },
      stateUpdates: { subStep: 'since:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
    };
  }

  return {
    responseTpl: { action: 'ask_operating_since', data: {} },
    stateUpdates: { activeIntent: 'SETUP_OPERATING_SINCE', subStep: 'since:ask', phase: 'AWAITING_RESPONSE', awaitingField: 'operatingSince', awaitingType: 'text' },
  };
}

function _parseDate(text) {
  const s = String(text).trim().toLowerCase();

  // "2019", "năm 2019"
  const yearMatch = s.match(/\b(19|20)\d{2}\b/);
  if (yearMatch) return new Date(`${yearMatch[0]}-01-01`);

  // "3 years ago", "5 năm"
  const agoMatch = s.match(/(\d+)\s*(year|năm|yr)/i);
  if (agoMatch) {
    const y = new Date().getFullYear() - parseInt(agoMatch[1]);
    return new Date(`${y}-01-01`);
  }

  // "March 2019"
  const monthYear = s.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s*(19|20)\d{2}/i);
  if (monthYear) {
    const d = new Date(monthYear[0]);
    return isNaN(d.getTime()) ? null : d;
  }

  return null;
}

async function _save(businessId, date) {
  if (!businessId) return;
  try {
    await prisma.new_business.update({ where: { id: Number(businessId) }, data: { start_date: date } });
  } catch (err) {
    console.error('[AppHub:SetupOperatingSince] DB update failed:', err.message);
  }
}

module.exports = { handle };
