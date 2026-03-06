const prisma = require('../../../../config/database');
const technicianDailyArrivalService = require('../../../../services/technicianDailyArrival.service');

async function handle(session, message, analysis) {
  const businessId = session.businessId;
  if (!businessId) {
    return { responseTpl: { action: 'shift_error', data: { error: 'no_business' } }, stateUpdates: { phase: 'IDLE' } };
  }

  const business = await prisma.new_business.findUnique({
    where: { id: Number(businessId) },
    select: { rotation_mode: true, timezone: true },
  });

  if (business?.rotation_mode !== 'chia_turn') {
    return { responseTpl: { action: 'shift_not_enabled', data: {} }, stateUpdates: { phase: 'IDLE', activeIntent: null } };
  }

  const timezone = business.timezone || 'America/New_York';
  const subStep = session.state.subStep;
  const fields = analysis?.extractedFields || {};

  // Pending confirmation sub-steps
  if (subStep === 'shift:confirm_start' && session.state._pendingTechId) {
    if (analysis.confirmed) return _startTech(businessId, session.state._pendingTechId, session.state._pendingTechName, timezone);
    if (analysis.declined) return { responseTpl: { action: 'shift_cancelled', data: {} }, stateUpdates: { phase: 'IDLE', activeIntent: null, subStep: null, _pendingTechId: null, _pendingTechName: null } };
  }
  if (subStep === 'shift:confirm_end' && session.state._pendingTechId) {
    if (analysis.confirmed) return _endTech(businessId, session.state._pendingTechId, session.state._pendingTechName, timezone);
    if (analysis.declined) return { responseTpl: { action: 'shift_cancelled', data: {} }, stateUpdates: { phase: 'IDLE', activeIntent: null, subStep: null, _pendingTechId: null, _pendingTechName: null } };
  }
  if (subStep === 'shift:which_action' && session.state._pendingTechId) {
    const msg = message.toLowerCase();
    if (/here|arrived|present|start|tới|có mặt|đi làm/i.test(msg)) {
      return _startTech(businessId, session.state._pendingTechId, session.state._pendingTechName, timezone);
    }
    if (/left|gone|end|leav|về|nghỉ|hết ca/i.test(msg)) {
      return _endTech(businessId, session.state._pendingTechId, session.state._pendingTechName, timezone);
    }
    return {
      responseTpl: { action: 'shift_which_action_clarify', data: { name: session.state._pendingTechName } },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'shiftAction', awaitingType: 'text' },
    };
  }

  // Determine what the manager wants
  const techName = fields.technicianName || _extractNameFromMessage(message);
  const msgLower = message.toLowerCase();
  const wantsToList = /who.*(here|present|working|arrived|today)|ai.*(có mặt|đi làm|tới)|thợ nào.*hôm nay/i.test(msgLower);
  const wantsToStart = /is here|arrived|present|came in|showed up|mark.*here|tới rồi|có mặt|đi làm/i.test(msgLower);
  const wantsToEnd = /left|end.*shift|gone|went home|clock.*out|về rồi|nghỉ|hết ca|về nhà/i.test(msgLower);

  // List who's present
  if (wantsToList && !techName) {
    return _listPresent(businessId, timezone);
  }

  // Name mentioned with arrival context
  if (techName && wantsToStart) {
    const tech = await _findTechByName(businessId, techName);
    if (!tech) return { responseTpl: { action: 'shift_tech_not_found', data: { name: techName } }, stateUpdates: { phase: 'IDLE', activeIntent: null } };
    return _startTech(businessId, tech.id, tech.full_name, timezone);
  }

  // Name mentioned with departure context
  if (techName && wantsToEnd) {
    const tech = await _findTechByName(businessId, techName);
    if (!tech) return { responseTpl: { action: 'shift_tech_not_found', data: { name: techName } }, stateUpdates: { phase: 'IDLE', activeIntent: null } };
    return _endTech(businessId, tech.id, tech.full_name, timezone);
  }

  // Name mentioned but no clear action → ask
  if (techName) {
    const tech = await _findTechByName(businessId, techName);
    if (!tech) return { responseTpl: { action: 'shift_tech_not_found', data: { name: techName } }, stateUpdates: { phase: 'IDLE', activeIntent: null } };
    return {
      responseTpl: { action: 'shift_which_action', data: { name: tech.full_name } },
      stateUpdates: {
        activeIntent: 'MANAGE_SHIFT', phase: 'AWAITING_RESPONSE', subStep: 'shift:which_action',
        awaitingField: 'shiftAction', awaitingType: 'text',
        _pendingTechId: tech.id, _pendingTechName: tech.full_name,
      },
    };
  }

  // No name, no list request → show who's present as default
  return _listPresent(businessId, timezone);
}

async function _listPresent(businessId, timezone) {
  const arrivals = await technicianDailyArrivalService.getArrivedTechnicians(Number(businessId), timezone);
  const allTechs = await prisma.technician.findMany({
    where: { business_id: Number(businessId), status: 'active' },
    select: { id: true, full_name: true },
    orderBy: { full_name: 'asc' },
  });

  const presentIds = new Set(arrivals.map(a => a.technician_id));
  const present = arrivals.map(a => a.technician?.full_name || `Tech #${a.technician_id}`);
  const absent = allTechs.filter(t => !presentIds.has(t.id)).map(t => t.full_name);

  return {
    responseTpl: {
      action: 'shift_list',
      data: { present, absent, presentCount: present.length, absentCount: absent.length, totalCount: allTechs.length },
    },
    stateUpdates: { phase: 'IDLE', activeIntent: null },
  };
}

async function _startTech(businessId, techId, techName, timezone) {
  const result = await technicianDailyArrivalService.startWork(Number(businessId), techId, timezone);
  if (result.alreadyStarted) {
    return {
      responseTpl: { action: 'shift_already_started', data: { name: techName } },
      stateUpdates: { phase: 'IDLE', activeIntent: null, subStep: null, _pendingTechId: null, _pendingTechName: null },
    };
  }
  return {
    responseTpl: { action: 'shift_started', data: { name: techName } },
    stateUpdates: { phase: 'IDLE', activeIntent: null, subStep: null, _pendingTechId: null, _pendingTechName: null },
  };
}

async function _endTech(businessId, techId, techName, timezone) {
  const result = await technicianDailyArrivalService.endWork(Number(businessId), techId, timezone);
  if (!result.success) {
    return {
      responseTpl: { action: 'shift_not_working', data: { name: techName } },
      stateUpdates: { phase: 'IDLE', activeIntent: null, subStep: null, _pendingTechId: null, _pendingTechName: null },
    };
  }
  return {
    responseTpl: { action: 'shift_ended', data: { name: techName } },
    stateUpdates: { phase: 'IDLE', activeIntent: null, subStep: null, _pendingTechId: null, _pendingTechName: null },
  };
}

async function _findTechByName(businessId, name) {
  const normalized = name.trim().toLowerCase();
  const techs = await prisma.technician.findMany({
    where: { business_id: Number(businessId), status: 'active' },
    select: { id: true, full_name: true },
  });
  // Exact match first, then partial
  return techs.find(t => t.full_name.toLowerCase() === normalized)
    || techs.find(t => t.full_name.toLowerCase().includes(normalized))
    || techs.find(t => normalized.includes(t.full_name.split(' ')[0].toLowerCase()))
    || null;
}

function _extractNameFromMessage(message) {
  // Try to extract a capitalized name that isn't a common word
  const skipWords = new Set(['i', 'im', 'the', 'is', 'are', 'has', 'who', 'what', 'can', 'you', 'mark', 'end', 'start', 'shift', 'work', 'here', 'today', 'left', 'home', 'please']);
  const words = message.split(/\s+/);
  for (const w of words) {
    if (w.length >= 2 && /^[A-Z]/.test(w) && !skipWords.has(w.toLowerCase())) {
      return w;
    }
  }
  return null;
}

module.exports = { handle };
