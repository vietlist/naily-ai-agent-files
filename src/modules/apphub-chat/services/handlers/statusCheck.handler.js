const intelligenceBridge = require('../intelligenceBridge.service');

const TASK_TYPE_LABELS = {
  schedule_gap: { en: 'a schedule gap', vi: 'một khoảng trống lịch' },
  review_reply_needed: { en: 'a review to reply to', vi: 'một đánh giá cần trả lời' },
  marketing_opportunity: { en: 'a marketing opportunity', vi: 'một cơ hội quảng bá' },
  eod_report: { en: 'an end-of-day report', vi: 'báo cáo cuối ngày' },
};

function _labelForType(type, lang) {
  return TASK_TYPE_LABELS[type]?.[lang] || (lang === 'vi' ? `một task (${type})` : `a task (${type})`);
}

async function handle(session, message, analysis) {
  const summary = await intelligenceBridge.getTaskSummary(session.businessId);

  if (!summary.count) {
    return {
      responseTpl: { action: 'no_tasks', data: {} },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
      taskSummary: summary,
    };
  }

  const lang = session.state.language || 'en';
  const taskLabels = summary.tasks.slice(0, 3).map(t => _labelForType(t.type, lang));

  return {
    responseTpl: {
      action: 'task_summary',
      data: { count: summary.count, urgentCount: summary.urgentCount, taskLabels },
    },
    stateUpdates: { phase: 'IDLE', activeIntent: null },
    taskSummary: summary,
    handoff: { target: 'tasks_panel', context: { businessId: session.businessId } },
  };
}

module.exports = { handle };
