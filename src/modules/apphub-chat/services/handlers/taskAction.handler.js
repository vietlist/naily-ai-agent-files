const intelligenceBridge = require('../intelligenceBridge.service');

/**
 * Fuzzy-match user message to a cached task by keywords in type/title.
 */
function _matchTask(message, tasks) {
  const lower = message.toLowerCase();

  const typeKeywords = {
    review_reply_needed: ['review', 'reply', 'đánh giá', 'trả lời'],
    schedule_gap: ['gap', 'schedule', 'opening', 'trống', 'lịch'],
    marketing_opportunity: ['marketing', 'promo', 'quảng bá'],
    eod_report: ['report', 'end of day', 'báo cáo'],
  };

  for (const task of tasks) {
    const keywords = typeKeywords[task.type] || [];
    if (keywords.some(kw => lower.includes(kw))) return task;
    if (task.title && lower.includes(task.title.toLowerCase().slice(0, 15))) return task;
  }

  return null;
}

async function handle(session, message, analysis) {
  const cached = await intelligenceBridge.getCachedTasks(session.businessId);
  const tasks = cached?.tasks || [];

  const matched = _matchTask(message, tasks);

  if (matched) {
    return {
      responseTpl: { action: 'task_action_found', data: { title: matched.title, type: matched.type } },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
      handoff: {
        target: 'tasks_panel',
        context: { businessId: session.businessId, taskId: matched.id, taskType: matched.type },
      },
    };
  }

  return {
    responseTpl: { action: 'task_action_general', data: {} },
    stateUpdates: { phase: 'IDLE', activeIntent: null },
    handoff: {
      target: 'tasks_panel',
      context: { businessId: session.businessId },
    },
  };
}

module.exports = { handle };
