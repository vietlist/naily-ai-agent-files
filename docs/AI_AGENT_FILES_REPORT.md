# Naily AI Agent Structure — File Reference Report

> **Purpose:** This document groups relevant files for understanding how Naily's AI agents, prompts, workflows, and APIs are organized. Use it to review the structure before extending the same framework for Vieti and Chefy.

**Recommendation:** Commit all current changes in this repo before sharing or copying files externally, so nothing is lost.

---

## 1. Overview: AI Agent Areas

| Area | Description | Primary Entry |
|------|-------------|---------------|
| **Business Chat** | Customer-facing chat (web, widget) — services, booking, hours, promotions | `businessChat.service.js` |
| **App Hub (Naily)** | Business owner chat — setup, tasks, guidance, automation | `appHubChatEngine.service.js` |
| **AI Receptionist** | Voice AI for incoming calls — booking, info, transfer | `aiReceptionist.service.js` |
| **AI SMS** | SMS chatbot + reminder replies + technician shift detection | `smsChatbot.service.js` + `appointmentReminderReply.controller.js` |

---

## 2. Business Chat

Customer-facing AI chat for services, booking, hours, promotions, combos, reviews.

### Core Logic & Prompts
| File | Purpose |
|------|---------|
| `src/modules/business/services/businessChat.service.js` | Main chat logic, prompts, query categorization, contextual AI responses |
| `src/modules/business/controllers/businessChat.controller.js` | HTTP handlers for chat endpoints |

### API Routes
| File | Endpoints |
|------|-----------|
| `src/modules/business/routes/businessChat.route.js` | `/api/v1/user/businesses/:businessId/chat/*` — start, send message, session, suggestions, context |

### Memory / Session
- Session stored in Redis (via `businessChat.service.js`)
- Session ID format: `chat_{businessId}_{timestamp}_{random}`

---

## 3. App Hub (Naily)

Business owner chat — setup flows, task guidance, scanner tasks, automation rules.

### Core Logic & Prompts
| File | Purpose |
|------|---------|
| `src/modules/apphub-chat/services/appHubChatEngine.service.js` | Main engine — routes intents, orchestrates handlers |
| `src/modules/apphub-chat/services/intentDetector.service.js` | **AI prompt library** — intent classification (GREETING, WHATS_NEXT, SETUP_*, SCANNER_TASK, etc.) |
| `src/modules/apphub-chat/services/fieldExtractor.service.js` | Extracts fields from user messages (name, hours, prices, etc.) |
| `src/modules/apphub-chat/services/responseFormatter.service.js` | Formats Naily's responses |
| `src/modules/apphub-chat/services/sessionManager.service.js` | Session state management |
| `src/modules/apphub-chat/services/stateValidator.service.js` | Validates setup state |
| `src/modules/apphub-chat/services/setupProgress.service.js` | Tracks setup progress |
| `src/modules/apphub-chat/services/autopilotReadiness.service.js` | Autopilot readiness checks |
| `src/modules/apphub-chat/services/intelligenceBridge.service.js` | Bridges to external intelligence |
| `src/modules/apphub-chat/services/couponBuilder.service.js` | Coupon creation logic |

### Handlers (Workflow / Automation Rules)
| File | Intent / Flow |
|------|---------------|
| `src/modules/apphub-chat/services/handlers/index.js` | Handler registry |
| `src/modules/apphub-chat/services/handlers/greeting.handler.js` | GREETING |
| `src/modules/apphub-chat/services/handlers/whatsNext.handler.js` | WHATS_NEXT |
| `src/modules/apphub-chat/services/handlers/setupProfile.handler.js` | SETUP_PROFILE |
| `src/modules/apphub-chat/services/handlers/setupServices.handler.js` | SETUP_SERVICES |
| `src/modules/apphub-chat/services/handlers/setupHours.handler.js` | SETUP_HOURS |
| `src/modules/apphub-chat/services/handlers/setupDescription.handler.js` | SETUP_DESCRIPTION |
| `src/modules/apphub-chat/services/handlers/setupAddress.handler.js` | SETUP_ADDRESS |
| `src/modules/apphub-chat/services/handlers/setupEmail.handler.js` | SETUP_EMAIL |
| `src/modules/apphub-chat/services/handlers/setupLogo.handler.js` | SETUP_LOGO |
| `src/modules/apphub-chat/services/handlers/setupSocial.handler.js` | SETUP_SOCIAL |
| `src/modules/apphub-chat/services/handlers/setupTestimonials.handler.js` | SETUP_TESTIMONIALS |
| `src/modules/apphub-chat/services/handlers/setupTechnician.handler.js` | SETUP_TECHNICIAN |
| `src/modules/apphub-chat/services/handlers/setupWalkin.handler.js` | SETUP_WALKIN |
| `src/modules/apphub-chat/services/handlers/setupLastMinuteBooking.handler.js` | SETUP_LAST_MINUTE_BOOKING |
| `src/modules/apphub-chat/services/handlers/setupOperatingSince.handler.js` | SETUP_OPERATING_SINCE |
| `src/modules/apphub-chat/services/handlers/setupRegistration.handler.js` | SETUP_REGISTRATION |
| `src/modules/apphub-chat/services/handlers/setupRotation.handler.js` | SETUP_ROTATION |
| `src/modules/apphub-chat/services/handlers/manageShift.handler.js` | MANAGE_SHIFT |
| `src/modules/apphub-chat/services/handlers/slowDays.handler.js` | SLOW_DAYS |
| `src/modules/apphub-chat/services/handlers/retentionHelp.handler.js` | RETENTION_HELP |
| `src/modules/apphub-chat/services/handlers/googleSuggestion.handler.js` | GOOGLE_SUGGESTION |
| `src/modules/apphub-chat/services/handlers/statusCheck.handler.js` | STATUS_CHECK |
| `src/modules/apphub-chat/services/handlers/analyticsRoute.handler.js` | ANALYTICS_QUESTION |
| `src/modules/apphub-chat/services/handlers/scannerTask.handler.js` | SCANNER_TASK |
| `src/modules/apphub-chat/services/handlers/taskAction.handler.js` | TASK_ACTION |

### Controllers & Routes
| File | Purpose |
|------|---------|
| `src/modules/apphub-chat/controllers/appHubChat.controller.js` | App Hub chat controller (internal) |
| `src/vietlist/controllers/appHubChat.controller.js` | VietList API controller for App Hub |
| `src/vietlist/routes/appHubChat.route.js` | `/api/v1/vietlist/app-hub/chat` (GET/POST) |
| `src/modules/apphub-chat/routes/appHubChat.route.js` | Internal App Hub routes (if any) |

### Memory / Session
- Session stored via `sessionManager.service.js` (Redis)
- State includes: `phase`, `activeIntent`, `businessId`, `messages`, `state` (setup fields)

---

## 4. AI Receptionist

Voice AI for incoming phone calls — greeting, booking, info, transfer to human.

### Core Logic & Prompts
| File | Purpose |
|------|---------|
| `src/modules/ai-receptionist/services/aiReceptionist.service.js` | Main voice AI logic, conversation flow, TwiML generation |
| `src/modules/ai-receptionist/services/aiAppointmentBooking.service.js` | Appointment booking — services, slots, booking creation |
| `src/modules/ai-receptionist/services/aiReceptionistConfig.service.js` | AI receptionist configuration |

### Controllers & Routes
| File | Purpose |
|------|---------|
| `src/modules/ai-receptionist/controllers/aiReceptionist.controller.js` | HTTP/TwiML webhooks for voice |
| `src/modules/ai-receptionist/controllers/aiReceptionistWebSocket.controller.js` | WebSocket-based ultra-low latency TTS |
| `src/modules/ai-receptionist/controllers/aiReceptionistConfig.controller.js` | Config CRUD |
| `src/modules/ai-receptionist/routes/aiReceptionist.route.js` | `/api/v1/ai-receptionist/*` |
| `src/modules/ai-receptionist/routes/aiReceptionistWebSocket.route.js` | WebSocket routes |

### Voice Webhooks (Twilio)
- Incoming call: `src/modules/voice/controllers/voice.controller.js` → `handleIncomingCall` → routes to AI receptionist
- `src/modules/voice/routes/voice.route.js` — `/api/v1/voice/incoming/:businessId`, `/status/:businessId`, etc.

### Memory / Schema
- Call context stored in Redis (call SID as key)
- `prisma/schema.prisma` — `business.ai_receptionist_name`, `ai_receptionist_personality`, `enable_ai_receptionist`

---

## 5. AI SMS

SMS chatbot (uses Business Chat) + appointment reminder replies + technician shift detection.

### Core Logic & Prompts
| File | Purpose |
|------|---------|
| `src/services/smsChatbot.service.js` | SMS entry point — delegates to `businessChat.service.js` for AI chat |
| `src/services/appointmentReminderReply.service.js` | Handles YES/CANCEL replies to reminder SMS |
| `src/modules/appointment/controllers/appointmentReminderReply.controller.js` | **SMS webhook** — routes: reminder reply, technician shift (LLM), or chatbot |
| `src/jobs/appointmentSMSReminderScheduler.js` | Sends reminder SMS ~2.5h before appointment |

### Technician Shift (LLM)
- `appointmentReminderReply.controller.js` — `SHIFT_INTENT_SYSTEM_PROMPT` (START_WORK, END_WORK, NONE)
- Uses `technicianDailyArrival.service.js` for shift updates

### API / Webhook
| Endpoint | Purpose |
|----------|---------|
| `POST /api/v1/appointments/sms-reply` | Twilio SMS webhook — all incoming SMS to business numbers |

### Related (Reminder Calls — Voice)
| File | Purpose |
|------|---------|
| `src/services/appointmentReminderCall.service.js` | AI reminder calls for "unsure" participants |
| `src/services/appointmentReminderActions.service.js` | Handles status changes from reminder replies |

---

## 6. Shared AI Infrastructure

### Agent Framework & AI Service
| File | Purpose |
|------|---------|
| `src/services/ai/agentFramework.js` | LLM + tools execution loop (tool-call parsing, iteration) |
| `src/services/ai/aiService.js` | Core AI text generation (Bedrock, etc.) |
| `src/services/ai/bedrockClient.js` | AWS Bedrock client |
| `src/services/ai/index.js` | AI service exports |
| `src/services/ai/aiCostRates.js` | Cost tracking |

### Other AI Services
| File | Purpose |
|------|---------|
| `src/services/ai/imageGeneration.service.js` | Image generation |
| `src/services/ai/serviceImagePromptGenerator.js` | Service image prompts |
| `src/modules/google-business/services/ai/*` | Google review AI reply (intent, formatter, data gatherer) |

---

## 7. Memory & Data Schema (Agent-Related)

### Prisma Schema (`prisma/schema.prisma`)
- `business.ai_receptionist_name`, `ai_receptionist_personality`, `enable_ai_receptionist`
- `business_twilio_phone` — links Twilio numbers to businesses (SMS, voice)
- `appointment`, `appointment_participant` — `reminder_sent_at`, status
- `technician` — shift/arrival tracking
- Session tables: `user_session`, `vietlist_user_session`, etc.

### Redis
- Chat sessions: `chat_session:{sessionId}`
- SMS sessions: `chat_session:sms_{businessId}_{phone}`
- Call context: keyed by Twilio Call SID
- App Hub sessions: via `sessionManager.service.js`

---

## 8. API Routes Summary

| Area | Base Path | Auth |
|------|-----------|------|
| Business Chat | `/api/v1/user/businesses/:businessId/chat/*` | None (public) |
| App Hub | `/api/v1/vietlist/app-hub/chat` | VietList bearer |
| AI Receptionist | `/api/v1/ai-receptionist/*`, `/api/v1/voice/incoming/:businessId` | Bearer / Twilio webhook |
| AI SMS | `POST /api/v1/appointments/sms-reply` | Twilio webhook (no auth) |

---

## 9. Suggested Review Order for Vieti/Chefy Extension

1. **Intent & prompts:** `intentDetector.service.js` (App Hub) — adapt intents for new domains
2. **Handler pattern:** `handlers/*.handler.js` — add new handlers for Vieti/Chefy flows
3. **Agent framework:** `agentFramework.js` — reuse for tool-calling agents
4. **Session/state:** `sessionManager.service.js`, `stateValidator.service.js` — extend state schema
5. **Business Chat:** `businessChat.service.js` — adapt for different business types (restaurant, etc.)

---

*Generated for Naily AI agent structure review. Commit all changes before sharing.*
