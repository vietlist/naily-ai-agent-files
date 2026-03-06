const categoryService = require('../../../services/categoryService');
const aiService = require('../../../services/ai/aiService');

function resolveCategory(categoryText) {
  if (!categoryText) return { categoryId: null, subcategoryId: null, categoryName: null, subcategoryName: null };

  const lower = String(categoryText).toLowerCase().trim();
  const allCategories = categoryService.getAllCategories();

  for (const cat of allCategories) {
    if (lower.includes(cat.categoryName.toLowerCase()) || lower === cat.categoryId) {
      return { categoryId: parseInt(cat.categoryId), categoryName: cat.categoryName, subcategoryId: null, subcategoryName: null };
    }
  }

  const patterns = [
    { test: /nail|móng|tiệm nail/i, categoryId: 1, subcategoryId: 1, subcategoryName: 'Nail Salon' },
    { test: /hair|tóc|salon|barber/i, categoryId: 1, subcategoryId: 2, subcategoryName: 'Hair Salon' },
    { test: /spa|massage|facial/i, categoryId: 1, subcategoryId: null, subcategoryName: null },
    { test: /food|restaurant|nhà hàng|quán ăn|phở|bún|cơm/i, categoryId: 2, subcategoryId: null, subcategoryName: null },
  ];

  for (const p of patterns) {
    if (p.test.test(lower)) {
      const catName = categoryService.getCategoryById(p.categoryId);
      return { categoryId: p.categoryId, categoryName: catName, subcategoryId: p.subcategoryId, subcategoryName: p.subcategoryName };
    }
  }

  return { categoryId: null, subcategoryId: null, categoryName: null, subcategoryName: null };
}

async function parseOperatingHours(hoursText, businessId) {
  if (!hoursText) return null;
  if (typeof hoursText === 'object' && hoursText.monday) return hoursText;

  const raw = String(hoursText).trim();
  if (!raw) return null;

  const systemPrompt = `You parse business operating hours into structured JSON.
Return ONLY a JSON object with all 7 days. Each day is:
{ "isOpen": true/false, "openTime": "HH:MM", "closeTime": "HH:MM" }

For closed days, set isOpen: false and use "00:00" for both times.
Use 24-hour format. All 7 days MUST be present.
Output ONLY valid JSON, no markdown, no explanation.`;

  const userPrompt = `Parse these hours: "${raw}"

Return JSON:
{"monday":{"isOpen":...,"openTime":"...","closeTime":"..."},"tuesday":...,"wednesday":...,"thursday":...,"friday":...,"saturday":...,"sunday":...}`;

  try {
    const result = await aiService.generateTextWithSystem(systemPrompt, userPrompt, {
      model: 'sonnet',
      maxTokens: 400,
      temperature: 0.1,
      context: { businessId, feature: 'APPHUB_CHAT_EXTRACT' },
    });

    if (result.success && result.data?.response) {
      let text = result.data.response.trim();
      if (text.startsWith('```')) text = text.replace(/^```\w*\n?/, '').replace(/```$/, '').trim();
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start !== -1 && end > start) text = text.slice(start, end + 1);
      const parsed = JSON.parse(text);

      const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
      const valid = days.every(d => parsed[d] && typeof parsed[d].isOpen === 'boolean');
      if (valid) return parsed;
    }
  } catch (err) {
    console.error('[FieldExtractor] LLM hours parsing failed:', err.message);
  }

  return { raw: hoursText };
}

function parsePrice(text) {
  if (typeof text === 'number') return text;
  const match = String(text).match(/[\d.]+/);
  return match ? parseFloat(match[0]) : 0;
}

function parseDuration(text) {
  if (typeof text === 'number') return text;
  const match = String(text).match(/\d+/);
  return match ? parseInt(match[0]) : 30;
}


module.exports = { resolveCategory, parseOperatingHours, parsePrice, parseDuration };
