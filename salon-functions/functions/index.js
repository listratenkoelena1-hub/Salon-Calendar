const { onDocumentCreated, onDocumentUpdated, onDocumentDeleted, onDocumentWritten } =
require("firebase-functions/v2/firestore");
const { onCall, HttpsError, onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");

const admin = require("firebase-admin");
const { FieldValue, Timestamp } = require("firebase-admin/firestore");
const fetch = require("node-fetch");
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const { canMutateAnyAppointment } = require("./appointment-access");
const { shouldProcessStaffPush } = require("./push-notification");
const {
  buildClientCancellationRecordComment,
  buildClientCancellationStaffMessage,
  buildSessionTokenHash,
  buildVerificationCodeHash,
  buildPhoneLookupVariants,
  getClientCancellationEligibility,
  getClientCancellationRecordState,
  getPhotoRetentionDeadlineMs,
  getVerificationRateDecision,
  isUpcomingAppointmentForClient,
  normalizeClientName,
  normalizePhoneDigits,
  secureHashesEqual
} = require("./booking-management");
const {
  SCHEDULE_SCHEMA_VERSION,
  appointmentUsesSchedule,
  buildScheduleSlots,
  cloneSlots,
  findScheduleOverlaps,
  getScheduleId,
  releaseAppointmentFromSlots,
  reserveAppointmentSlots
} = require("./appointment-schedule");
const {
  applyHistoryPreferences,
  filterClientHistoryRecordsForIdentity,
  getClientNoShowWarning,
  getServiceFingerprint,
  normalizePhone,
  parseServiceIntent,
  stripPrivateAppointmentFields,
  summarizeClientHistory
} = require("./client-history-core");
const {
  APPOINTMENT_PRIVATE_COLLECTION,
  CLIENT_HISTORY_COLLECTION,
  CLIENT_PROFILE_COLLECTION,
  CLIENT_SCHEMA_VERSION,
  CLIENT_SUMMARY_VERSION,
  applyClientIdentityPlan,
  deleteClientAppointmentRecords,
  getCachedProfileSummary,
  identityFromPrivateData,
  invalidateClientProfileSummary,
  loadClientHistoryInTransaction,
  planClientIdentityInTransaction,
  readClientContext,
  readClientIdentity,
  readPhoneClient,
  writeClientAppointmentRecords
} = require("./client-history-store");
const {
  ACTIVITY_LOG_PAGE_LIMIT,
  getActivityLogCreatedAtSearchRange,
  isVisibleActivityLogEventType,
  redactPhoneLikeText,
  serializeStaffActivityLogEntry
} = require("./activity-log-access");
const {
  getBookingDurationDecision
} = require("./booking-duration");
const {
  rotateAnyoneCandidates,
  selectAnyoneCandidate
} = require("./anyone-rotation");
const {
  buildHandsFeetSplitRequest
} = require("./anyone-service-split");
const {
  STAFF_ONBOARDING_VERSION,
  buildStaffWelcomeEmail
} = require("./staff-onboarding-core");
const {
  detectChatLanguage,
  getChatLanguageOptions,
  getChatTextHash,
  normalizeChatLanguage,
  normalizeChatText,
  translateChatText
} = require("./staff-chat-translation");
const {
  buildOnlineBookingReminderBody,
  getReminderDateKeys,
  isOnlineBookingReminderDue
} = require("./online-booking-reminder");
const {
  appointmentToDuplicateCandidate,
  buildPossibleDuplicateBookingWarning,
  dashReceiptToDuplicateCandidate,
  findPossibleDuplicateBookings,
  getDuplicateBookingDateRange
} = require("./possible-duplicate-booking");
const {
  enqueueDashReconciliation,
  enqueueDashSource,
  dateKeyInTimeZone,
  getDailyReconciliationWindows,
  getDashPollingWindow,
  buildDashMonitorOutcomeMessage,
  buildDashMonitorDetail,
  checkDashMonitorAvailability,
  DASH_AVAILABILITY_TEXT,
  importDashAppointment,
  loadDashConfig,
  loadDashMappings,
  makeWeeklyOccurrence,
  weeklyRuleActiveOnDate,
  runDashSyncCycle
} = require("./dash-sync-runner");
const { resolveLocalStaffForDashName } = require("./dash-sync-core");

admin.initializeApp();
const db = admin.firestore();

const ANYONE_ID = "anyone";
const APPOINTMENT_SCHEDULE_COLLECTION = "appointmentSchedules";
const ANYONE_ASSIGNMENT_STATE_COLLECTION = "onlineBookingAssignmentState";
const ANYONE_ASSIGNMENT_STATE_DOCUMENT = "anyone";
const SLOT_COUNT = 49;
const ANYONE_DISPLAY_DURATION = 1;
const ANYONE_REQUIRED_DURATION = 4;
const MAX_PHOTO_LINKS = 2;
const MAX_REQUEST_TEXT = 1200;
const BOOKING_DURATION = 4;
const BOOKING_LATEST_START_SLOT = 42; // 6:30 PM
const BOOKING_MIN_LEAD_MINUTES = 60;
const SALON_TIME_ZONE = "America/Edmonton";
const BOOKING_SERVICE_GROUPS = ["manicure", "pedicure", "acrylics", "brows", "waxing", "lashes"];
const DEFAULT_BOOKING_SERVICE_GROUPS = ["manicure", "pedicure"];
const MAX_PHOTO_UPLOADS = 3;
const MAX_PHOTO_BYTES = 1250000;
const STAFF_NOTIFICATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CHAT_TRANSLATION_CACHE_COLLECTION = "chatTranslations";
const RELEASE_NOTICE_VERSION = "chat-translation-v1";
const PUSH_DEVICE_TTL_MS = 120 * 24 * 60 * 60 * 1000;
const PHOTO_COLLECTION = "onlineBookingPhotos";
const PHOTO_STORAGE_PREFIX = "online-booking-photos";
const PHOTO_REVIEW_BASE_URL = "https://rosesnails-calendar.web.app/booking-photo";
const PHOTO_BUCKET_NAME = "rosesnails-calendar.firebasestorage.app";
const EMAIL_QUEUE_COLLECTION = "EmailQueue";
const STAFF_CALENDAR_URL = "https://rosesnails-calendar.web.app";
const SMS_QUEUE_COLLECTION = "SmsQueue";
const ONLINE_BOOKING_REMINDER_QUEUE_PREFIX = "online-booking-reminder-";
const SMS_STATUS_CALLBACK_URL = "https://us-central1-rosesnails-calendar.cloudfunctions.net/twilioSmsStatus";
const BOOKING_VERIFICATION_COLLECTION = "onlineBookingVerificationChallenges";
const BOOKING_VERIFICATION_RATE_COLLECTION = "onlineBookingVerificationRateLimits";
const BOOKING_VERIFICATION_CODE_TTL_MS = 10 * 60 * 1000;
const BOOKING_VERIFICATION_SESSION_TTL_MS = 20 * 60 * 1000;
const BOOKING_VERIFICATION_CLEANUP_TTL_MS = 24 * 60 * 60 * 1000;
const BOOKING_VERIFICATION_MAX_ATTEMPTS = 5;
const CLIENT_CANCELLATION_MIN_NOTICE_MINUTES = 3 * 60;
const MAX_CLIENT_CANCELLATION_COMMENT = 500;
const SALON_PHONE_E164 = "+17804066767";
const SALON_PHONE_DISPLAY = "+1 780-406-6767";
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER || "+15876060462";
const BOOKING_EMAIL_CONTACT_COLLECTION = "onlineBookingEmailContacts";
const BOOKING_EMAIL_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const PRIVACY_CONSENT_VERSION = "privacy-consent-v3-2026-09-06";
const EMAIL_DEFAULT_FROM_NAME = "Rose's Nails";
const EMAIL_DEFAULT_FROM_EMAIL = "booking@rosesnailslondonderry.ca";
const EMAIL_PROVIDER = process.env.EMAIL_PROVIDER || "gmailTest";
const EMAIL_TEST_GMAIL_USER = "rosesnails13721@gmail.com";
const EMAIL_FROM_NAME = process.env.EMAIL_FROM_NAME || EMAIL_DEFAULT_FROM_NAME;
const EMAIL_FROM_EMAIL = process.env.EMAIL_FROM_EMAIL || (EMAIL_PROVIDER === "gmailTest" ? EMAIL_TEST_GMAIL_USER : EMAIL_DEFAULT_FROM_EMAIL);
const GMAIL_APP_PASSWORD = defineSecret("GMAIL_APP_PASSWORD");
const TWILIO_ACCOUNT_SID = defineSecret("TWILIO_ACCOUNT_SID");
const TWILIO_AUTH_TOKEN = defineSecret("TWILIO_AUTH_TOKEN");
const CLIENT_LOOKUP_PEPPER = defineSecret("CLIENT_LOOKUP_PEPPER");
const DASH_BOOKING_EMAIL = defineSecret("DASH_BOOKING_EMAIL");
const DASH_BOOKING_PASSWORD = defineSecret("DASH_BOOKING_PASSWORD");

function getClientLookupPepper() {
  const value = String(CLIENT_LOOKUP_PEPPER.value() || "").trim();
  if (!value) throw new Error("CLIENT_LOOKUP_PEPPER is not configured.");
  return value;
}

/* === ÐÐÐ¡Ð¢Ð ÐžÐ™ÐšÐ˜ TELEGRAM === */
// Operational pause: keep the Telegram integration intact while preventing
// queue writes and outbound messages. Set to false to resume Telegram.
const TELEGRAM_NOTIFICATIONS_PAUSED = true;
const BOT_TOKEN = "8570779845:AAHbb2LI4judUopNFDiMN3-gXmLzusRe9JE";

// ===== TELEGRAM MODE =====
// test â†’ ÑÐ¾Ð¾Ð±Ñ‰ÐµÐ½Ð¸Ñ Ð¸Ð´ÑƒÑ‚ Ñ‚Ð¾Ð»ÑŒÐºÐ¾ Ñ‚ÐµÐ±Ðµ
// prod â†’ ÑÐ¾Ð¾Ð±Ñ‰ÐµÐ½Ð¸Ñ Ð¸Ð´ÑƒÑ‚ Ð² Ð¾Ð±Ñ‰Ð¸Ð¹ Ñ‡Ð°Ñ‚ ÑÐ°Ð»Ð¾Ð½Ð°
const TELEGRAM_MODE = "prod";

const TELEGRAM_CHAT_PROD = "-1003851620923"; // Ð¾Ð±Ñ‰Ð¸Ð¹ Ñ‡Ð°Ñ‚ ÑÐ°Ð»Ð¾Ð½Ð°
const TELEGRAM_CHAT_TEST = "1864541569";     // Ñ‚Ð²Ð¾Ð¹ Ð»Ð¸Ñ‡Ð½Ñ‹Ð¹ Telegram ID

const CHAT_ID =
  TELEGRAM_MODE === "test"
    ? TELEGRAM_CHAT_TEST
    : TELEGRAM_CHAT_PROD;

/* === Ð’Ð¡ÐŸÐžÐœÐžÐ“ÐÐ¢Ð•Ð›Ð¬ÐÐ«Ð• Ð¤Ð£ÐÐšÐ¦Ð˜Ð˜ === */

// ÑÐ»Ð¾Ñ‚ â†’ Ð²Ñ€ÐµÐ¼Ñ (Ñ 08:00, ÑˆÐ°Ð³ 15 Ð¼Ð¸Ð½)
function slotToTime(slot) {

if (slot >= 48) {
  return "8:00 PM";
}

const totalMinutes = 8 * 60 + slot * 15;
let hours = Math.floor(totalMinutes / 60);
const minutes = totalMinutes % 60;

const ampm = hours >= 12 ? "PM" : "AM";
hours = hours % 12 || 12;

return `${hours}:${minutes.toString().padStart(2, "0")} ${ampm}`;
}

// Ð´Ð»Ð¸Ñ‚ÐµÐ»ÑŒÐ½Ð¾ÑÑ‚ÑŒ Ð² HH:MM Ð¸Ð»Ð¸ Ð¿Ñ€Ð¾Ñ‡ÐµÑ€Ðº Ð´Ð»Ñ Anyone
function formatDuration(slots, staffName) {
if (staffName === "Anyone") return "â€”";
const minutes = slots * 15;
const h = Math.floor(minutes / 60);
const m = minutes % 60;
return `${h.toString().padStart(2, "0")}:${m.toString().padStart(2, "0")}`;
}
function formatMoney(cents) {
const value = Number(cents) || 0;
return `$${(value / 100).toFixed(2)}`;
}
function wait(ms) {
return new Promise(resolve => setTimeout(resolve, ms));
}
function normalizeOptionalEmail(value) {
const email = String(value || "").trim().toLowerCase();
if (!email) return "";
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  throw new HttpsError("invalid-argument", "Invalid email.");
}
return email;
}
function escapeHtml(value) {
return String(value || "")
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#39;");
}
function plainLines(lines) {
return lines.filter(Boolean).join("\n");
}
function buildBookingEmailContent(eventType, data) {
const client = data.client || "there";
const dateLine = [data.bookingDate, data.bookingTime].filter(Boolean).join(" at ");
const staffLine = data.staffName ? `Technician: ${data.staffName}` : "";
const serviceLine = data.service ? `Service: ${data.service}` : "";
const contactUsLine = `please contact us at ${SALON_PHONE_DISPLAY}`;
const salonPhoneHtml = `<a href="tel:${SALON_PHONE_E164}">${escapeHtml(SALON_PHONE_DISPLAY)}</a>`;

if (eventType === "booking_confirmed") {
  const text = plainLines([
    `Hello ${client},`,
    "",
    `Your appointment is confirmed${dateLine ? ` for ${dateLine}` : ""}.`,
    staffLine,
    serviceLine,
    "",
    "See you soon.",
    "",
    `If anything changes, please let us know at ${SALON_PHONE_DISPLAY}.`
  ]);
  return {
    subject: "Rose's Nails appointment confirmed",
    text,
    html: `<p>Hello ${escapeHtml(client)},</p><p>Your appointment is confirmed${dateLine ? ` for ${escapeHtml(dateLine)}` : ""}.</p>${staffLine ? `<p>${escapeHtml(staffLine)}</p>` : ""}${serviceLine ? `<p>${escapeHtml(serviceLine)}</p>` : ""}<p>See you soon.</p><p>If anything changes, please let us know at ${salonPhoneHtml}.</p>`
  };
}

if (eventType === "booking_unavailable") {
  const text = plainLines([
    `Hello ${client},`,
    "",
    "The time you selected is no longer available or does not have enough time for the requested service.",
    "Our team will contact you to offer another time, day, or technician for your visit.",
    `If you do not hear from us soon, ${contactUsLine}.`
  ]);
  return {
    subject: "Rose's Nails booking request update",
    text,
    html: `<p>Hello ${escapeHtml(client)},</p><p>The time you selected is no longer available or does not have enough time for the requested service.</p><p>Our team will contact you to offer another time, day, or technician for your visit.</p><p>If you do not hear from us soon, please contact us at ${salonPhoneHtml}.</p>`
  };
}

if (eventType === "booking_canceled") {
  const appointmentLine = `Your appointment${dateLine ? ` on ${dateLine}` : ""}${data.staffName ? ` with ${data.staffName}` : ""} has been cancelled.`;
  const text = plainLines([
    `Hello ${client},`,
    "",
    appointmentLine,
    "",
    "We hope to see you again soon.",
    "",
    "Roses Nails"
  ]);
  return {
    subject: "Your Roses Nails appointment has been cancelled",
    text,
    html: `<p>Hello ${escapeHtml(client)},</p><p>${escapeHtml(appointmentLine)}</p><p>We hope to see you again soon.</p><p>Roses Nails</p>`
  };
}

if (eventType === "booking_rescheduled") {
  const previousLine = [data.previousBookingDate, data.previousBookingTime].filter(Boolean).join(" at ");
  const previousAppointmentLine = `Previous appointment: ${previousLine || "Previous time"}${data.previousStaffName ? ` with ${data.previousStaffName}` : ""}`;
  const newAppointmentLine = `New appointment: ${dateLine || "New time"}${data.staffName ? ` with ${data.staffName}` : ""}`;
  const text = plainLines([
    `Hello ${client},`,
    "",
    "Your appointment has been successfully rescheduled.",
    "",
    previousAppointmentLine,
    newAppointmentLine,
    "",
    "We look forward to seeing you.",
    "",
    "Roses Nails"
  ]);
  return {
    subject: "Your Roses Nails appointment has been rescheduled",
    text,
    html: `<p>Hello ${escapeHtml(client)},</p><p>Your appointment has been successfully rescheduled.</p><p><strong>${escapeHtml(previousAppointmentLine)}</strong><br><strong>${escapeHtml(newAppointmentLine)}</strong></p><p>We look forward to seeing you.</p><p>Roses Nails</p>`
  };
}

const text = plainLines([
  `Hello ${client},`,
  "",
  `We received your booking request${dateLine ? ` for ${dateLine}` : ""}.`,
  staffLine,
  serviceLine,
  "This appointment is not confirmed yet.",
  "Your request is under review. After we review it, you will receive a confirmation or an update by text message, phone, or email if you added one.",
  `If you do not hear from us soon, ${contactUsLine}.`
]);
return {
  subject: "Rose's Nails booking request received",
  text,
  html: `<p>Hello ${escapeHtml(client)},</p><p>We received your booking request${dateLine ? ` for ${escapeHtml(dateLine)}` : ""}.</p>${staffLine ? `<p>${escapeHtml(staffLine)}</p>` : ""}${serviceLine ? `<p>${escapeHtml(serviceLine)}</p>` : ""}<p>This appointment is not confirmed yet.</p><p>Your request is under review. After we review it, you will receive a confirmation or an update by text message, phone, or email if you added one.</p><p>If you do not hear from us soon, please contact us at ${salonPhoneHtml}.</p>`
};
}
function buildBookingEmailQueueDoc({
  eventType,
  appointmentId,
  appointmentData,
  previousAppointmentData = null,
  staffRecords,
  email
}) {
const staffName = appointmentData.clientNotificationStaffName ||
  getStaffName(staffRecords, appointmentData.staffId);
const previousStaffName = previousAppointmentData
  ? (previousAppointmentData.clientNotificationStaffName ||
    getStaffName(staffRecords, previousAppointmentData.staffId))
  : "";
const service = appointmentData.note || "";
const content = buildBookingEmailContent(eventType, {
  client: appointmentData.client,
  bookingDate: formatDate(appointmentData.date),
  bookingTime: slotToTime(appointmentData.start),
  staffName,
  service,
  previousBookingDate: previousAppointmentData ? formatDate(previousAppointmentData.date) : "",
  previousBookingTime: previousAppointmentData ? slotToTime(previousAppointmentData.start) : "",
  previousStaffName
});
return {
  status: "pending",
  to: email,
  fromName: EMAIL_FROM_NAME,
  fromEmail: EMAIL_FROM_EMAIL,
  subject: content.subject,
  text: content.text,
  html: content.html,
  eventType,
  entityType: "appointment",
  entityId: appointmentId,
  client: appointmentData.client,
  email,
  bookingDate: appointmentData.date,
  bookingTime: slotToTime(appointmentData.start),
  staffId: appointmentData.staffId,
  staffName,
  service,
  createdAt: FieldValue.serverTimestamp(),
  source: "onlineBooking"
};
}
function getBookingEmailContactExpiry(appointmentDate) {
const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(appointmentDate || ""));
const minimumExpiryMs = Date.now() + BOOKING_EMAIL_TTL_MS;
if (!match) return Timestamp.fromMillis(minimumExpiryMs);
const appointmentRetentionMs = Date.UTC(
  Number(match[1]),
  Number(match[2]) - 1,
  Number(match[3]) + 2
);
return Timestamp.fromMillis(Math.max(minimumExpiryMs, appointmentRetentionMs));
}
function buildBookingEmailContactDoc({ email, appointmentId, requestId, appointmentDate }) {
return {
  email,
  appointmentId,
  requestId,
  status: "active",
  createdAt: FieldValue.serverTimestamp(),
  expiresAt: getBookingEmailContactExpiry(appointmentDate),
  purpose: "appointment_email_notifications_only"
};
}

function getBookingStatusEmailEvent(status) {
if (status === "confirmed") return "booking_confirmed";
if (status === "declined") return "booking_unavailable";
return null;
}

function getBookingStatusSmsEvent(status) {
if (status === "confirmed") return "booking_confirmed";
if (status === "declined") return "booking_unavailable";
return null;
}

function hasOnlineBookingDeclineHistory(data) {
  if (!data) return false;
  if (data.status === "declined") return true;
  if (data.declinedAt) return true;
  const comment = String(data.cancelComment || "").toLowerCase();
  return data.canceled === true && comment.includes("online booking request declined");
}

function normalizePhoneToE164(value) {
const digits = String(value || "").replace(/\D/g, "");
if (!digits) return "";
if (digits.length === 10) return `+1${digits}`;
if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
return String(value || "").trim().startsWith("+") ? `+${digits}` : "";
}

function getPhoneLast4(value) {
const digits = String(value || "").replace(/\D/g, "");
return digits.slice(-4) || "unknown";
}

function buildBookingSmsContent(eventType, data) {
const dateLine = [data.bookingDate, data.bookingTime].filter(Boolean).join(" at ");
if (eventType === "booking_confirmed") {
  const staffLine = data.staffName ? ` with ${data.staffName}` : "";
  return `Your appointment at Rose's Nails is confirmed${dateLine ? ` for ${dateLine}` : ""}${staffLine}. See you soon!`;
}
if (eventType === "booking_canceled") {
  return `Roses Nails: Your appointment${dateLine ? ` on ${dateLine}` : ""} has been cancelled. We hope to see you again soon.`;
}
if (eventType === "booking_rescheduled") {
  const previousLine = [data.previousBookingDate, data.previousBookingTime].filter(Boolean).join(" at ");
  const staffLine = data.staffName ? ` with ${data.staffName}` : "";
  const fullBody = `Roses Nails: Your appointment was moved${previousLine ? ` from ${previousLine}` : ""}${dateLine ? ` to ${dateLine}` : ""}${staffLine}. See you then!`;
  if (fullBody.length <= 160) return fullBody;
  return `Roses Nails: Your appointment was moved${previousLine ? ` from ${previousLine}` : ""}${dateLine ? ` to ${dateLine}` : ""}. See you then!`;
}
return "Your online booking request at Rose's Nails cannot be confirmed for the selected time. We will contact you soon to find a better option.";
}

function buildBookingSmsQueueDoc({
  eventType,
  appointmentId,
  appointmentData,
  previousAppointmentData = null,
  staffRecords
}) {
const staffName = appointmentData.clientNotificationStaffName ||
  getStaffName(staffRecords, appointmentData.staffId);
const to = normalizePhoneToE164(appointmentData.phone);
const body = buildBookingSmsContent(eventType, {
  bookingDate: formatDate(appointmentData.date),
  bookingTime: slotToTime(appointmentData.start),
  staffName,
  previousBookingDate: previousAppointmentData ? formatDate(previousAppointmentData.date) : "",
  previousBookingTime: previousAppointmentData ? slotToTime(previousAppointmentData.start) : ""
});
return {
  status: to ? "pending" : "skipped",
  to,
  from: TWILIO_FROM_NUMBER,
  body,
  eventType,
  entityType: "appointment",
  entityId: appointmentId,
  client: appointmentData.client || null,
  phoneLast4: getPhoneLast4(appointmentData.phone),
  bookingDate: appointmentData.date,
  bookingTime: slotToTime(appointmentData.start),
  staffId: appointmentData.staffId,
  staffName,
  createdAt: FieldValue.serverTimestamp(),
  source: "onlineBooking"
};
}

async function sendSmsViaTwilio(smsDoc, { queueId = "" } = {}) {
const accountSid = TWILIO_ACCOUNT_SID.value();
const authToken = TWILIO_AUTH_TOKEN.value();
if (!accountSid || !authToken || !TWILIO_FROM_NUMBER) {
  return { skipped: true, reason: "twilio_not_configured" };
}

const body = new URLSearchParams({
  To: smsDoc.to,
  From: TWILIO_FROM_NUMBER,
  Body: smsDoc.body
});
if (queueId) {
  body.set("StatusCallback", `${SMS_STATUS_CALLBACK_URL}?queueId=${encodeURIComponent(queueId)}`);
}
const auth = Buffer.from(`${accountSid}:${authToken}`).toString("base64");
const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
  method: "POST",
  headers: {
    Authorization: `Basic ${auth}`,
    "Content-Type": "application/x-www-form-urlencoded"
  },
  body
});
const responseText = await response.text();
let parsed = {};
try {
  parsed = JSON.parse(responseText);
} catch (error) {
  parsed = { raw: responseText };
}
if (!response.ok) {
  throw new Error(`Twilio SMS error ${response.status}: ${parsed.message || responseText}`);
}
return { providerMessageId: parsed.sid || null, providerStatus: parsed.status || null };
}

function getConfiguredEmailFrom() {
return {
  name: process.env.EMAIL_FROM_NAME || EMAIL_FROM_NAME,
  email: process.env.EMAIL_FROM_EMAIL || EMAIL_FROM_EMAIL
};
}
async function sendEmailViaGmailTest(emailDoc) {
const password = GMAIL_APP_PASSWORD.value();
if (!password) {
  return { skipped: true, reason: "gmail_not_configured" };
}

const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: EMAIL_TEST_GMAIL_USER,
    pass: password
  }
});

const result = await transporter.sendMail({
  from: `${EMAIL_DEFAULT_FROM_NAME} <${EMAIL_TEST_GMAIL_USER}>`,
  to: emailDoc.to,
  subject: emailDoc.subject,
  text: emailDoc.text,
  html: emailDoc.html || undefined
});

return { providerMessageId: result.messageId || null };
}

async function sendEmailViaResend(emailDoc) {
const apiKey = process.env.RESEND_API_KEY;
const from = getConfiguredEmailFrom();
if (!apiKey || !from.email) {
  return { skipped: true, reason: "not_configured" };
}

// Production email sending should use the salon domain rosesnailslondonderry.ca
// after DNS verification in Resend: SPF, DKIM, and DMARC.
const response = await fetch("https://api.resend.com/emails", {
  method: "POST",
  headers: {
    "Authorization": `Bearer ${apiKey}`,
    "Content-Type": "application/json"
  },
  body: JSON.stringify({
    from: `${from.name} <${from.email}>`,
    to: [emailDoc.to],
    subject: emailDoc.subject,
    text: emailDoc.text,
    html: emailDoc.html || undefined
  })
});
const body = await response.text();
if (!response.ok) {
  throw new Error(`Resend error ${response.status}: ${body}`);
}
let parsed = {};
try {
  parsed = JSON.parse(body);
} catch (error) {
  parsed = {};
}
return { providerMessageId: parsed.id || null };
}

async function sendEmailViaProvider(emailDoc) {
if (EMAIL_PROVIDER === "gmailTest") {
  return sendEmailViaGmailTest(emailDoc);
}
if (EMAIL_PROVIDER === "resend") {
  return sendEmailViaResend(emailDoc);
}
return { skipped: true, reason: `unsupported_provider_${EMAIL_PROVIDER}` };
}
async function sendBookingEmail(emailDoc) {
return sendEmailViaProvider(emailDoc);
}

function assertString(value, field, { min = 0, max = 500 } = {}) {
  const text = String(value || "").trim();
  if (text.length < min) {
    throw new HttpsError("invalid-argument", `${field} is required.`);
  }
  if (text.length > max) {
    throw new HttpsError("invalid-argument", `${field} is too long.`);
  }
  return text;
}

function assertDate(value) {
  const date = assertString(value, "date", { min: 10, max: 10 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new HttpsError("invalid-argument", "Invalid date.");
  }
  const [year, month, day] = date.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new HttpsError("invalid-argument", "Invalid date.");
  }
  return date;
}

function assertSlot(value) {
  const slot = Number(value);
  if (!Number.isInteger(slot) || slot < 0 || slot >= SLOT_COUNT) {
    throw new HttpsError("invalid-argument", "Invalid time.");
  }
  return slot;
}

function getSalonBookingHours(dateStr) {
  const weekday = getLocalDate(dateStr).getDay();
  if (weekday === 0 || weekday === 6) {
    return { start: 8, end: 40 }; // 10:00 AM - 6:00 PM
  }
  return { start: 8, end: 48 }; // 10:00 AM - 8:00 PM
}

function getSalonNowParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SALON_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(now).reduce((acc, part) => {
    if (part.type !== "literal") acc[part.type] = part.value;
    return acc;
  }, {});

  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute)
  };
}

function getMinimumBookableSlot(dateStr, now = new Date()) {
  const current = getSalonNowParts(now);
  if (dateStr < current.date) return Number.POSITIVE_INFINITY;
  if (dateStr > current.date) return 0;

  const earliestMinutes = current.minutes + BOOKING_MIN_LEAD_MINUTES;
  const minutesFromCalendarStart = earliestMinutes - 8 * 60;
  return Math.max(0, Math.ceil(minutesFromCalendarStart / 15));
}

function isBookableOnlineStart({ date, start, duration = BOOKING_DURATION, now = new Date() }) {
  const hours = getSalonBookingHours(date);
  const minStart = Math.max(hours.start, getMinimumBookableSlot(date, now));
  return start >= minStart && start <= BOOKING_LATEST_START_SLOT && start + duration <= hours.end;
}

function normalizeServiceGroups(value) {
  const raw = Array.isArray(value) ? value : [value];
  const groups = [];

  raw.forEach(item => {
    const normalized = String(item || "").trim().toLowerCase();
    if (!normalized) return;
    if (["nail", "nails"].includes(normalized)) {
      groups.push("manicure", "pedicure");
      return;
    }
    if (["mani", "manicure"].includes(normalized)) groups.push("manicure");
    else if (["pedi", "pedicure"].includes(normalized)) groups.push("pedicure");
    else if (["acrylic", "acrylics"].includes(normalized)) groups.push("acrylics");
    else if (["brow", "brows", "eyebrow", "eyebrows"].includes(normalized)) groups.push("brows");
    else if (["wax", "waxing"].includes(normalized)) groups.push("waxing");
    else if (["lash", "lashes", "eyelash", "eyelashes"].includes(normalized)) groups.push("lashes");
    else if (BOOKING_SERVICE_GROUPS.includes(normalized)) groups.push(normalized);
  });

  return [...new Set(groups)];
}

function inferServiceGroupsFromText(text) {
  const normalized = String(text || "").toLowerCase();
  const groups = [];
  const serviceIntent = parseServiceIntent({ serviceDetails: normalized });

  if (/brow|eyebrow|tint/.test(normalized)) groups.push("brows");
  if (/lash|eyelash/.test(normalized)) groups.push("lashes");
  if (/wax|waxing/.test(normalized) && !/brow|eyebrow/.test(normalized)) groups.push("waxing");
  if (/acrylic|акрил/.test(normalized)) groups.push("acrylics");
  if (serviceIntent.feet) groups.push("pedicure");
  if (serviceIntent.hands && !/^acrylic/.test(serviceIntent.hands.key || "")) groups.push("manicure");
  if (!serviceIntent.hands && /nail|gel|shellac|french|design/.test(normalized)) groups.push("manicure");

  return [...new Set(groups)];
}

function getRequestedServiceGroups(input = {}) {
  const explicitGroups = normalizeServiceGroups(input.serviceGroups || input.selectedServiceGroups);
  if (explicitGroups.length) return explicitGroups;

  const selectedText = Array.isArray(input.selectedServices)
    ? input.selectedServices.join(" ")
    : "";
  const inferred = inferServiceGroupsFromText(`${selectedText} ${input.serviceDetails || ""}`);
  return inferred.length ? inferred : [...DEFAULT_BOOKING_SERVICE_GROUPS];
}

function isActiveStaffRecord(staffRecord) {
  return staffRecord?.active !== false;
}

function getActiveStaffRecords(staffRecords) {
  return staffRecords.filter(isActiveStaffRecord);
}

function getStaffServiceGroups(staffRecord) {
  const configured = normalizeServiceGroups(
    staffRecord?.bookingServiceGroups ||
    staffRecord?.serviceGroups ||
    staffRecord?.services
  );
  return configured.length ? configured : [...DEFAULT_BOOKING_SERVICE_GROUPS];
}

function staffCanDoServiceGroups(staffRecord, requestedGroups) {
  const staffGroups = getStaffServiceGroups(staffRecord);
  return requestedGroups.every(group => staffGroups.includes(group));
}

function rangesOverlap(aStart, aEnd, bStart, bEnd) {
  return Math.max(aStart, bStart) < Math.min(aEnd, bEnd);
}

function getLocalDate(dateStr) {
  const [year, month, day] = String(dateStr || "").split("-").map(Number);
  return new Date(year, month - 1, day);
}

function isWeeklyRuleActiveOnDate(rule, dateStr) {
  if (rule.enabled === false) return false;

  const checkDate = getLocalDate(dateStr);

  if (rule.startDate && checkDate < getLocalDate(rule.startDate)) return false;
  if (rule.endDate && checkDate > getLocalDate(rule.endDate)) return false;

  return true;
}

function hasWeeklyExceptionForDate(offWorkRecords, weeklyId, dateStr) {
  return offWorkRecords.some(o =>
    o.weeklyException === true &&
    o.weeklyId === weeklyId &&
    o.date === dateStr
  );
}

function getOffWorkOccurrencesForDate({ offWorkRecords, weeklyOffRecords, date, staffId }) {
  const selectedDate = getLocalDate(date);
  const weekday = selectedDate.getDay();

  const manual = offWorkRecords
    .filter(o => {
      if (o.weeklyException === true) return false;
      if (o.date !== date) return false;
      if (o.staffId !== staffId) return false;
      return true;
    })
    .map(o => ({
      allDay: o.allDay === true,
      start: o.allDay === true ? 0 : Number(o.start),
      end: o.allDay === true ? SLOT_COUNT : Number(o.end)
    }));

  const weekly = weeklyOffRecords
    .filter(w => {
      if (w.enabled === false) return false;
      if (w.staffId !== staffId) return false;
      if (Number(w.weekday) !== weekday) return false;
      if (!isWeeklyRuleActiveOnDate(w, date)) return false;
      if (hasWeeklyExceptionForDate(offWorkRecords, w.id, date)) return false;
      return true;
    })
    .map(w => ({
      allDay: w.allDay === true,
      start: w.allDay === true ? 0 : Number(w.start),
      end: w.allDay === true ? SLOT_COUNT : Number(w.end)
    }));

  return weekly.concat(manual);
}

function isActiveAppointment(a) {
  return a && a.noShow !== true && a.canceled !== true;
}

function appointmentBlocksStaff(a, staffId, date, start, end) {
  if (!isActiveAppointment(a)) return false;
  if (a.staffId !== staffId) return false;
  if (a.date !== date) return false;
  const appointmentStart = Number(a.start);
  const appointmentEnd = appointmentStart + Math.max(Number(a.duration) || 1, 1);
  return rangesOverlap(start, end, appointmentStart, appointmentEnd);
}

function staffHasOffWork(offWorkRecords, weeklyOffRecords, staffId, date, start, end) {
  return getOffWorkOccurrencesForDate({
    offWorkRecords,
    weeklyOffRecords,
    date,
    staffId
  }).some(o => o.allDay || rangesOverlap(start, end, o.start, o.end));
}

function realStaffAvailable({
  staffId,
  date,
  start,
  end,
  appointments,
  offWorkRecords,
  weeklyOffRecords
}) {
  if (!staffId || staffId === ANYONE_ID) return false;
  if (appointments.some(a => appointmentBlocksStaff(a, staffId, date, start, end))) return false;
  if (staffHasOffWork(offWorkRecords, weeklyOffRecords, staffId, date, start, end)) return false;
  return true;
}

function assertAppointmentStart(value) {
  const slot = Number(value);
  if (!Number.isInteger(slot) || slot < -1 || slot >= SLOT_COUNT) {
    throw new HttpsError("invalid-argument", "Invalid appointment time.");
  }
  return slot;
}

function assertAppointmentDuration(value, staffId) {
  if (staffId === ANYONE_ID) return ANYONE_DISPLAY_DURATION;
  const duration = Number(value);
  if (!Number.isInteger(duration) || duration < 1 || duration > 48) {
    throw new HttpsError("invalid-argument", "Invalid appointment duration.");
  }
  return duration;
}

function assertAppointmentToken(value, field, { min = 12, max = 100 } = {}) {
  const token = assertString(value, field, { min, max });
  if (!/^[A-Za-z0-9_-]+$/.test(token)) {
    throw new HttpsError("invalid-argument", `Invalid ${field}.`);
  }
  return token;
}

function normalizeOptionalText(value, field, max) {
  if (value === null || value === undefined) return null;
  const text = assertString(value, field, { max });
  return text || null;
}

function sanitizeAppointmentForm(input, actor) {
  const raw = input && typeof input === "object" ? input : {};
  const staffId = assertString(raw.staffId, "staffId", { min: 1, max: 100 });
  const submittedPhone = normalizeOptionalText(raw.phone, "phone", 40);
  const phone = actor.role === "manager" ? submittedPhone : null;
  const groupTagInput = normalizeOptionalText(raw.groupTag, "groupTag", 40);
  const groupTag = actor.role === "manager" && groupTagInput && /^[A-Za-z0-9_-]+$/.test(groupTagInput)
    ? groupTagInput
    : null;

  return {
    date: assertDate(raw.date),
    staffId,
    phone,
    phoneLookup: normalizePhoneDigits(phone) || null,
    start: assertAppointmentStart(raw.start),
    duration: assertAppointmentDuration(raw.duration, staffId),
    client: assertString(raw.client, "client", { max: 120 }),
    note: assertString(raw.note, "note", { max: 2500 }),
    groupTag,
    noShow: raw.noShow === true,
    canceled: raw.canceled === true,
    cancelComment: raw.canceled === true
      ? normalizeOptionalText(raw.cancelComment, "cancelComment", 500)
      : null
  };
}

function isPendingOnlineRequest(appointment) {
  return Boolean(
    appointment &&
    appointment.type === "online_booking_request" &&
    appointment.status === "request" &&
    appointment.canceled !== true
  );
}

function isPendingDashRequest(appointment) {
  return Boolean(
    appointment &&
    appointment.type === "dash_booking_request" &&
    appointment.source === "dash_booking" &&
    appointment.status === "request" &&
    appointment.canceled !== true
  );
}

function isPendingAppointmentRequest(appointment) {
  return isPendingOnlineRequest(appointment) || isPendingDashRequest(appointment);
}

function isDeclinedOnlineRequest(appointment) {
  return Boolean(
    appointment &&
    appointment.source === "online_booking" &&
    appointment.status === "declined"
  );
}

function getAppointmentSaveAction(before, after) {
  if (!before) return "create";
  if (before.canceled !== true && after.canceled === true) return "cancel";
  if (before.canceled === true && after.canceled !== true) return "cancel_removed";
  if (before.noShow !== true && after.noShow === true) return "no_show";
  if (before.noShow === true && after.noShow !== true) return "no_show_removed";
  if (before.date !== after.date) return "move";
  return "edit";
}

function hasSameScheduledPlacement(before, after) {
  return Boolean(
    appointmentUsesSchedule(before, ANYONE_ID) &&
    appointmentUsesSchedule(after, ANYONE_ID) &&
    before.date === after.date &&
    before.staffId === after.staffId &&
    Number(before.start) === Number(after.start) &&
    Number(before.duration) === Number(after.duration)
  );
}

function getAppointmentScheduleDescriptor(appointment) {
  if (!appointmentUsesSchedule(appointment, ANYONE_ID)) return null;
  const date = appointment.date;
  const staffId = appointment.staffId;
  return {
    key: getScheduleId(date, staffId),
    date,
    staffId
  };
}

async function loadAppointmentScheduleStates(tx, appointments) {
  const descriptors = new Map();
  appointments.forEach(appointment => {
    const descriptor = getAppointmentScheduleDescriptor(appointment);
    if (descriptor) descriptors.set(descriptor.key, descriptor);
  });

  const states = new Map();
  for (const descriptor of descriptors.values()) {
    const ref = db.collection(APPOINTMENT_SCHEDULE_COLLECTION).doc(descriptor.key);
    const snap = await tx.get(ref);
    states.set(descriptor.key, {
      ...descriptor,
      ref,
      exists: snap.exists,
      slots: snap.exists ? cloneSlots(snap.data()?.slots) : null,
      changed: false
    });
  }

  const appointmentsByDate = new Map();
  for (const state of states.values()) {
    if (state.exists || appointmentsByDate.has(state.date)) continue;
    const snap = await tx.get(db.collection("appointments").where("date", "==", state.date));
    appointmentsByDate.set(state.date, snap.docs.map(docSnap => ({
      id: docSnap.id,
      ...docSnap.data()
    })));
  }

  for (const state of states.values()) {
    if (state.exists) continue;
    state.slots = buildScheduleSlots(appointmentsByDate.get(state.date) || [], {
      date: state.date,
      staffId: state.staffId,
      anyoneId: ANYONE_ID
    });
  }

  return states;
}

function updateAppointmentScheduleStates(states, before, after, appointmentId) {
  const beforeDescriptor = getAppointmentScheduleDescriptor(before);
  const afterDescriptor = getAppointmentScheduleDescriptor(after);
  const samePlacement = hasSameScheduledPlacement(before, after);

  if (beforeDescriptor && !samePlacement) {
    const state = states.get(beforeDescriptor.key);
    state.slots = releaseAppointmentFromSlots(state.slots, before, appointmentId);
    state.changed = true;
  }

  if (afterDescriptor && !samePlacement) {
    const state = states.get(afterDescriptor.key);
    try {
      state.slots = reserveAppointmentSlots(state.slots, after, appointmentId);
      state.changed = true;
    } catch (error) {
      if (error?.code === "appointment-conflict") {
        throw new HttpsError(
          "already-exists",
          "This time is already occupied by another appointment.",
          {
            reason: "appointment-conflict",
            conflictingAppointmentIds: error.conflictingAppointmentIds || []
          }
        );
      }
      throw error;
    }
  }
}

function writeAppointmentScheduleStates(tx, states) {
  for (const state of states.values()) {
    if (state.exists && !state.changed) continue;
    tx.set(state.ref, {
      schemaVersion: SCHEDULE_SCHEMA_VERSION,
      date: state.date,
      staffId: state.staffId,
      slots: state.slots,
      updatedAt: FieldValue.serverTimestamp()
    });
  }
}

async function getAuthorizedCalendarActor(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "You must be signed in.");
  }

  const userSnap = await db.collection("users").doc(request.auth.uid).get();
  if (!userSnap.exists) {
    throw new HttpsError("permission-denied", "User profile not found.");
  }

  const profile = userSnap.data() || {};
  const role = String(profile.role || "").trim();
  if (!canMutateAnyAppointment(role)) {
    throw new HttpsError("permission-denied", "This user cannot change appointments.");
  }

  const staffId = profile.staffId ? String(profile.staffId) : null;
  let staffName = "";
  if (staffId) {
    const staffSnap = await db.collection("staff").doc(staffId).get();
    staffName = staffSnap.exists ? String(staffSnap.data()?.name || "").trim() : "";
  }

  const label = role === "reception"
    ? "Reception"
    : (staffName || (role === "manager" ? "Manager" : "Staff"));

  return { uid: request.auth.uid, role, staffId, label };
}

async function requireManagerActor(request) {
  const actor = await getAuthorizedCalendarActor(request);
  if (actor.role !== "manager") {
    throw new HttpsError("permission-denied", "Manager access is required.");
  }
  return actor;
}

exports.recordManagerAssistantUsage = onCall({ region: "us-central1", maxInstances: 2 }, async request => {
  await requireManagerActor(request);
  const { kind, event, firstResponse } = request.data || {};
  const kinds = ["character", "intro", "welcome", "duration-fit", "duration-no-fit",
    "anyone-assignment", "anyone-no-fit", "online-pending", "dash-reminder", "other-prompt"];
  const actions = ["shown", "close", "character-close", "leave-current", "assign-anyone",
    "set-duration", "choose-another-time", "open-online-request", "dash-checked",
    "dash-remind-later", "preference-on", "preference-off", "other-action"];
  if (!kinds.includes(kind) || (kind === "character" ? event !== "click" : !actions.includes(event))) {
    throw new HttpsError("invalid-argument", "Unknown assistant usage category.");
  }
  const now = Date.now();
  const ref = db.collection("dashSyncConfig").doc("assistantUsageWeek20261205");
  return db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const startsAt = snap.data()?.startsAt?.toMillis() ?? now;
    const endsAt = startsAt + 7 * 24 * 60 * 60 * 1000;
    if (now >= endsAt) return { active: false };
    const counters = { [event]: FieldValue.increment(1) };
    if (kind !== "character" && event !== "shown" && firstResponse === true) {
      counters.responded = FieldValue.increment(1);
    }
    tx.set(ref, {
      startsAt: Timestamp.fromMillis(startsAt),
      endsAt: Timestamp.fromMillis(endsAt),
      totals: { [kind]: counters }
    }, { merge: true });
    return { active: true, endsAt };
  });
});

function getStaffChatTranslationCacheRef(messageId) {
  return db.collection("dashSyncConfig")
    .doc("runtime")
    .collection(CHAT_TRANSLATION_CACHE_COLLECTION)
    .doc(messageId);
}

function canActorReadStaffChatMessage(actor, message) {
  if (actor.role === "manager") return message.visibleToManager !== false;
  if (actor.role !== "staff" || !actor.staffId) return false;
  const audience = Array.isArray(message.audienceStaffIds)
    ? message.audienceStaffIds.map(value => String(value))
    : [];
  return message.visibleToAllStaff === true ||
    audience.includes(actor.staffId) ||
    String(message.recipientStaffId || "") === actor.staffId;
}

async function loadAuthorizedStaffChatMessage(request) {
  const actor = await getAuthorizedCalendarActor(request);
  if (!["manager", "staff"].includes(actor.role)) {
    throw new HttpsError("permission-denied", "Chat translation is available to managers and staff.");
  }

  const messageId = assertAppointmentToken(request.data?.messageId, "messageId", { min: 12, max: 100 });
  const snapshot = await db.collection("staffMessages").doc(messageId).get();
  if (!snapshot.exists) throw new HttpsError("not-found", "Chat message not found.");

  const message = snapshot.data() || {};
  if (message.eventType !== "staff_message" || message.source !== "calendar_chat") {
    throw new HttpsError("failed-precondition", "Only ordinary chat messages can be translated.");
  }
  if (!canActorReadStaffChatMessage(actor, message)) {
    throw new HttpsError("permission-denied", "This chat message is not available to this user.");
  }

  const text = normalizeChatText(message.body);
  if (!text) throw new HttpsError("failed-precondition", "This chat message has no text to translate.");
  const attachmentType = String(message.attachment?.type || "");
  if (attachmentType && ["Photo", "Voice message"].includes(text)) {
    throw new HttpsError("failed-precondition", "Attachment-only messages cannot be translated.");
  }

  return { actor, messageId, message, text, sourceHash: getChatTextHash(text) };
}

async function getGoogleCloudTranslationAccessToken() {
  const token = await admin.credential.applicationDefault().getAccessToken();
  if (!token?.access_token) throw new Error("Google Cloud access token is unavailable.");
  return token.access_token;
}

function getGoogleCloudProjectId() {
  return process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "rosesnails-calendar";
}

async function detectAndCacheStaffChatLanguage(context, cacheData = {}) {
  const accessToken = await getGoogleCloudTranslationAccessToken();
  const sourceLanguage = await detectChatLanguage({
    projectId: getGoogleCloudProjectId(),
    accessToken,
    text: context.text,
    fetchImpl: fetch
  });
  const cacheRef = getStaffChatTranslationCacheRef(context.messageId);
  const translations = cacheData.sourceHash === context.sourceHash && cacheData.translations
    ? cacheData.translations
    : {};
  await cacheRef.set({
    messageId: context.messageId,
    sourceHash: context.sourceHash,
    sourceLanguage,
    translations,
    updatedAt: FieldValue.serverTimestamp(),
    expiresAt: context.message.expiresAt || Timestamp.fromMillis(Date.now() + STAFF_NOTIFICATION_TTL_MS)
  }, { merge: true });
  return sourceLanguage;
}

exports.detectStaffChatLanguage = onCall(
  { region: "us-central1", maxInstances: 10 },
  async request => {
    const context = await loadAuthorizedStaffChatMessage(request);
    const cacheRef = getStaffChatTranslationCacheRef(context.messageId);
    const cacheSnapshot = await cacheRef.get();
    const cacheData = cacheSnapshot.exists ? cacheSnapshot.data() || {} : {};
    try {
      const cachedLanguage = cacheData.sourceHash === context.sourceHash
        ? normalizeChatLanguage(cacheData.sourceLanguage)
        : "";
      const sourceLanguage = cachedLanguage || await detectAndCacheStaffChatLanguage(context, cacheData);
      return {
        ok: true,
        sourceLanguage,
        targetLanguages: getChatLanguageOptions(sourceLanguage),
        cached: Boolean(cachedLanguage)
      };
    } catch (error) {
      console.error("Staff chat language detection failed:", error);
      throw new HttpsError("unavailable", "Translation is temporarily unavailable.");
    }
  }
);

exports.translateStaffChatMessage = onCall(
  { region: "us-central1", maxInstances: 10 },
  async request => {
    const context = await loadAuthorizedStaffChatMessage(request);
    const targetLanguage = normalizeChatLanguage(request.data?.targetLanguage);
    if (!targetLanguage) throw new HttpsError("invalid-argument", "Unsupported target language.");

    const cacheRef = getStaffChatTranslationCacheRef(context.messageId);
    let cacheSnapshot = await cacheRef.get();
    let cacheData = cacheSnapshot.exists ? cacheSnapshot.data() || {} : {};
    try {
      let sourceLanguage = cacheData.sourceHash === context.sourceHash
        ? normalizeChatLanguage(cacheData.sourceLanguage)
        : "";
      if (!sourceLanguage) {
        sourceLanguage = await detectAndCacheStaffChatLanguage(context, cacheData);
        cacheSnapshot = await cacheRef.get();
        cacheData = cacheSnapshot.exists ? cacheSnapshot.data() || {} : {};
      }
      if (targetLanguage === sourceLanguage) {
        return { ok: true, sourceLanguage, targetLanguage, translatedText: context.text, cached: true };
      }
      if (!getChatLanguageOptions(sourceLanguage).includes(targetLanguage)) {
        throw new HttpsError("invalid-argument", "Unsupported target language.");
      }

      const cachedTranslation = cacheData.sourceHash === context.sourceHash
        ? String(cacheData.translations?.[targetLanguage] || "").trim()
        : "";
      if (cachedTranslation) {
        return { ok: true, sourceLanguage, targetLanguage, translatedText: cachedTranslation, cached: true };
      }

      const accessToken = await getGoogleCloudTranslationAccessToken();
      const translated = await translateChatText({
        projectId: getGoogleCloudProjectId(),
        accessToken,
        text: context.text,
        targetLanguage,
        fetchImpl: fetch
      });
      sourceLanguage = normalizeChatLanguage(translated.detectedLanguage) || sourceLanguage;
      const latestSnapshot = await cacheRef.get();
      const latest = latestSnapshot.exists ? latestSnapshot.data() || {} : {};
      const translations = latest.sourceHash === context.sourceHash && latest.translations
        ? { ...latest.translations }
        : {};
      translations[targetLanguage] = translated.translatedText;
      await cacheRef.set({
        messageId: context.messageId,
        sourceHash: context.sourceHash,
        sourceLanguage,
        translations,
        updatedAt: FieldValue.serverTimestamp(),
        expiresAt: context.message.expiresAt || Timestamp.fromMillis(Date.now() + STAFF_NOTIFICATION_TTL_MS)
      }, { merge: true });
      return {
        ok: true,
        sourceLanguage,
        targetLanguage,
        translatedText: translated.translatedText,
        cached: false
      };
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      console.error("Staff chat translation failed:", error);
      throw new HttpsError("unavailable", "Translation is temporarily unavailable.");
    }
  }
);

function getAnyoneRemainingCapacity({
  date,
  start,
  appointments,
  staffRecords,
  offWorkRecords,
  weeklyOffRecords,
  requestedGroups = DEFAULT_BOOKING_SERVICE_GROUPS,
  durationInput = {},
  clientSummary = null
}) {
  const realStaff = staffRecords
    .filter(s => s.id && s.id !== ANYONE_ID)
    .filter(s => s.bookingEnabled !== false)
    .filter(s => s.availableForAnyone !== false)
    .filter(s => staffCanDoServiceGroups(s, requestedGroups))
    .map(s => ({
      ...s,
      requestedDuration: getBookingDurationDecision({
        ...durationInput,
        requestedGroups
      }, s, clientSummary).duration
    }));
  const availableStaffCount = realStaff.filter(s => realStaffAvailable({
    staffId: s.id,
    date,
    start,
    end: start + s.requestedDuration,
    appointments,
    offWorkRecords,
    weeklyOffRecords
  }) && isBookableOnlineStart({
    date,
    start,
    duration: s.requestedDuration
  })).length;

  const existingAnyoneCount = appointments.filter(a => {
    if (!isActiveAppointment(a)) return false;
    if (a.staffId !== ANYONE_ID) return false;
    if (a.date !== date) return false;
    const anyoneStart = Number(a.start);
    return rangesOverlap(
      start,
      start + ANYONE_REQUIRED_DURATION,
      anyoneStart,
      anyoneStart + ANYONE_REQUIRED_DURATION
    );
  }).length;

  const singleStaffCapacity = availableStaffCount - existingAnyoneCount;
  if (singleStaffCapacity > 0) return singleStaffCapacity;

  const splitPlan = getSequentialAnyoneSplitPlan({
    date,
    start,
    appointments,
    staffRecords,
    offWorkRecords,
    weeklyOffRecords,
    requestedGroups,
    durationInput,
    clientSummary
  });
  return splitPlan && existingAnyoneCount === 0 ? 1 : 0;
}

function getSequentialAnyoneSplitPlan({
  date,
  start,
  appointments,
  staffRecords,
  offWorkRecords,
  weeklyOffRecords,
  requestedGroups,
  durationInput,
  clientSummary = null,
  effectiveIntent = null,
  lastAssignedStaffId = ""
}) {
  const splitRequest = buildHandsFeetSplitRequest({
    ...durationInput,
    requestedGroups
  }, effectiveIntent);
  if (!splitRequest) return null;

  const eligibleStaff = staffRecords
    .filter(staff => staff.id && staff.id !== ANYONE_ID)
    .filter(staff => staff.bookingEnabled !== false)
    .filter(staff => staff.availableForAnyone !== false);
  const handsCandidates = rotateAnyoneCandidates(
    eligibleStaff.filter(staff => staffCanDoServiceGroups(staff, splitRequest.hands.requestedGroups)),
    lastAssignedStaffId
  );

  for (const handsStaff of handsCandidates) {
    const handsDecision = getBookingDurationDecision(splitRequest.hands, handsStaff, clientSummary);
    const handsDuration = handsDecision.duration;
    const feetStart = start + handsDuration;
    if (!isBookableOnlineStart({ date, start, duration: handsDuration })) continue;
    if (!realStaffAvailable({
      staffId: handsStaff.id,
      date,
      start,
      end: feetStart,
      appointments,
      offWorkRecords,
      weeklyOffRecords
    })) continue;

    const feetCandidates = rotateAnyoneCandidates(
      eligibleStaff
        .filter(staff => staff.id !== handsStaff.id)
        .filter(staff => staffCanDoServiceGroups(staff, splitRequest.feet.requestedGroups)),
      handsStaff.id
    );
    for (const feetStaff of feetCandidates) {
      const feetDecision = getBookingDurationDecision(splitRequest.feet, feetStaff, clientSummary);
      const feetDuration = feetDecision.duration;
      if (!isBookableOnlineStart({ date, start: feetStart, duration: feetDuration })) continue;
      if (!realStaffAvailable({
        staffId: feetStaff.id,
        date,
        start: feetStart,
        end: feetStart + feetDuration,
        appointments,
        offWorkRecords,
        weeklyOffRecords
      })) continue;
      return {
        hands: {
          ...splitRequest.hands,
          staff: handsStaff,
          start,
          durationDecision: handsDecision
        },
        feet: {
          ...splitRequest.feet,
          staff: feetStaff,
          start: feetStart,
          durationDecision: feetDecision
        }
      };
    }
  }
  return null;
}

function getAvailabilityForDate({
  date,
  requestedGroups,
  durationInput = {},
  appointments,
  staffRecords,
  offWorkRecords,
  weeklyOffRecords,
  clientSummary = null
}) {
  const hours = getSalonBookingHours(date);
  const minBookableSlot = Math.max(hours.start, getMinimumBookableSlot(date));
  const maxBookableStartSlot = Math.min(BOOKING_LATEST_START_SLOT, hours.end - 1);
  const realStaff = staffRecords
    .filter(s => s.id && s.id !== ANYONE_ID)
    .filter(s => s.bookingEnabled !== false)
    .map(s => {
      const durationDecision = getBookingDurationDecision({
        ...durationInput,
        requestedGroups
      }, s, clientSummary);
      return {
        id: s.id,
        name: s.name || "Staff",
        availableForAnyone: s.availableForAnyone !== false,
        serviceGroups: getStaffServiceGroups(s),
        canDoRequestedServices: staffCanDoServiceGroups(s, requestedGroups),
        requestedDuration: durationDecision.duration
      };
    });

  const times = [];

  for (let slot = minBookableSlot; slot <= maxBookableStartSlot; slot++) {
    const availableStaff = realStaff
      .filter(s => s.canDoRequestedServices)
      .filter(s => isBookableOnlineStart({ date, start: slot, duration: s.requestedDuration }))
      .filter(s => realStaffAvailable({
        staffId: s.id,
        date,
        start: slot,
        end: slot + s.requestedDuration,
        appointments,
        offWorkRecords,
        weeklyOffRecords
      }))
      .map(s => s.id);

    const anyoneRemainingCapacity = isBookableOnlineStart({ date, start: slot, duration: ANYONE_REQUIRED_DURATION })
      ? getAnyoneRemainingCapacity({
          date,
          start: slot,
          appointments,
          staffRecords,
          offWorkRecords,
          weeklyOffRecords,
          requestedGroups,
          durationInput,
          clientSummary
        })
      : 0;

    if (availableStaff.length || anyoneRemainingCapacity > 0) {
      times.push({
        slot,
        label: slotToTime(slot),
        availableStaff,
        anyoneAvailable: anyoneRemainingCapacity > 0,
        anyoneRemainingCapacity: Math.max(0, anyoneRemainingCapacity)
      });
    }
  }

  return {
    date,
    serviceGroups: requestedGroups,
    staff: realStaff.map(member => ({
      id: member.id,
      name: member.name,
      serviceGroups: member.serviceGroups
    })),
    times
  };
}

function buildRequestNote({ selectedServices, serviceDetails }) {
  return String(serviceDetails || "").trim().slice(0, MAX_REQUEST_TEXT);
}

function getStaffName(staffRecords, staffId) {
  if (staffId === ANYONE_ID) return "Anyone";
  return staffRecords.find(s => s.id === staffId)?.name || "Staff";
}


function stripNotificationHtml(value) {
  return String(value || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function buildStaffNotificationDoc({
  message,
  eventType,
  entityType,
  entityId,
  staffId,
  staffName,
  photoReviewUrl = "",
  source = "calendar",
  messageGroupId = ""
}) {
  const body = stripNotificationHtml(message);
  const priority = eventType === "online_request_created" ||
    eventType === "new_app" ||
    eventType === "moved" ||
    eventType === "canceled" ||
    eventType === "deleted_app"
      ? "key"
      : "secondary";

  const titleMap = {
    online_request_created: "Online booking request",
    online_request_confirmed: "Online request confirmed",
    online_request_declined: "Online request declined",
    new_app: "New appointment",
    moved: "Appointment moved",
    updated_app: "Appointment updated",
    canceled: "Appointment canceled",
    deleted_app: "Appointment deleted",
    no_show: "No-show"
  };

  return {
    recipientStaffId: staffId || "",
    recipientStaffName: staffName || "",
    visibleToManager: true,
    title: titleMap[eventType] || "Calendar message",
    body,
    eventType,
    entityType,
    entityId: entityId || "",
    staffId: staffId || "",
    staffName: staffName || "",
    priority,
    pushEligible: priority === "key",
    photoReviewUrl,
    readBy: {},
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromDate(new Date(Date.now() + STAFF_NOTIFICATION_TTL_MS)),
    source,
    messageGroupId
  };
}

function buildCanonicalStaffMessageDoc({
  message,
  eventType,
  entityType,
  entityId,
  staffId,
  staffName,
  staffRecords,
  photoReviewUrl = "",
  source = "calendar",
  messageGroupId = "",
  importantToAllStaff = false
}) {
  const legacy = buildStaffNotificationDoc({
    message,
    eventType,
    entityType,
    entityId,
    staffId,
    staffName,
    photoReviewUrl,
    source,
    messageGroupId
  });
  const audienceStaffIds = staffRecords
    .filter(staff => staff.active !== false)
    .map(staff => staff.id)
    .filter(id => id && id !== ANYONE_ID);
  const anyoneRelated = importantToAllStaff === true || staffId === ANYONE_ID;
  return {
    ...legacy,
    recipientStaffId: "",
    recipientStaffName: "",
    visibleToAllStaff: true,
    audienceVersion: 2,
    audienceStaffIds,
    importantStaffIds: anyoneRelated
      ? audienceStaffIds
      : staffId && staffId !== ANYONE_ID ? [staffId] : [],
    managerPriority: "key",
    staffDefaultPriority: anyoneRelated ? "key" : "secondary",
    pushEligible: true,
    notificationLink: "https://rosesnails-calendar.web.app"
  };
}

function buildOnlineBookingTelegramMessage(data, staffRecords) {
  const staffName = getStaffName(staffRecords, data.staffId);
  const requestedStaffName = data.requestedStaffId === ANYONE_ID ? "ANYONE" : staffName;
  const noteLine = data.note ? `\n${data.note}` : "";
  const photoLine = data.photoReviewUrl ? `\nPhotos: <a href="${data.photoReviewUrl}">open temporary photos</a>` : "";
  const assignmentLine = data.requestedStaffId === ANYONE_ID && data.staffId !== ANYONE_ID
    ? `\nAssigned to <b>${staffName}</b> by the Anyone rotation.`
    : "";
  const warningLine = data.requestWarning
    ? `\n\n⚠️ <b>${escapeHtml(data.requestWarning)}</b>`
    : "";
  const duplicateWarningLine = data.possibleDuplicateWarning
    ? `\n\n${escapeHtml(data.possibleDuplicateWarning)}`
    : "";
  return `ONLINE BOOKING REQUEST\n${data.client} requested <b>${requestedStaffName}</b> - <u>${formatDate(data.date)}</u> at <i>${slotToTime(data.start)}</i>.${noteLine}${photoLine}${assignmentLine}${warningLine}${duplicateWarningLine}`;
}

function buildAppointmentLogDetails(data, staffRecords) {
  const staffName = getStaffName(staffRecords, data.staffId);
  const base = data.note ? `${data.client} - ${data.note}` : data.client;
  const durationMinutes = Math.max(1, Number(data.duration) || 1) * 15;
  const durationText = durationMinutes % 60
    ? `${Math.floor(durationMinutes / 60) ? `${Math.floor(durationMinutes / 60)} hr ` : ""}${durationMinutes % 60} min`
    : `${durationMinutes / 60} hr`;
  const source = data.source === "dash_booking"
    ? "Dash Booking"
    : (data.source === "online_booking" || data.type === "online_booking_request"
        ? "Online Booking"
        : "Calendar");
  return `${base}; ${formatDate(data.date)}, at ${slotToTime(data.start)}; ${staffName}; duration ${durationText}; source ${source}`;
}

// Ð´Ð°Ñ‚Ð° Ð±ÐµÐ· Ð³Ð¾Ð´Ð°: Friday, January 23
function formatDate(dateStr) {
const date = new Date(dateStr);
return date.toLocaleDateString("en-US", {
weekday: "long",
day: "numeric",
month: "long",
});
}

// Ð¾Ñ‚Ð¿Ñ€Ð°Ð²ÐºÐ° Ð² Telegram
async function sendTelegram(text) {
if (TELEGRAM_NOTIFICATIONS_PAUSED) return;
await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
method: "POST",
headers: { "Content-Type": "application/json" },
body: JSON.stringify({
chat_id: CHAT_ID,
text,
parse_mode: "HTML",
}),
});
}

function readTwilioParam(req, name) {
if (req.body && typeof req.body === "object" && req.body[name] !== undefined) {
  return String(req.body[name] || "");
}
const raw = req.rawBody ? req.rawBody.toString("utf8") : "";
return new URLSearchParams(raw).get(name) || "";
}

function readTwilioParams(req) {
const params = {};
if (req.body && typeof req.body === "object") {
  Object.keys(req.body).forEach(key => {
    params[key] = String(req.body[key] || "");
  });
  return params;
}
const raw = req.rawBody ? req.rawBody.toString("utf8") : "";
for (const [key, value] of new URLSearchParams(raw).entries()) {
  params[key] = value;
}
return params;
}

function validateTwilioSignature(req) {
const authToken = TWILIO_AUTH_TOKEN.value();
const signature = req.get("x-twilio-signature") || "";
if (!authToken || !signature) return false;
const params = readTwilioParams(req);
const url = `https://${req.get("host")}${req.originalUrl}`;
const data = Object.keys(params).sort().reduce((acc, key) => acc + key + params[key], url);
const expected = crypto.createHmac("sha1", authToken).update(data).digest("base64");
if (signature.length !== expected.length) return false;
return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

function buildIncomingSmsTelegramMessage({ from, body }) {
const last4 = getPhoneLast4(from);
const cleanBody = String(body || "").trim() || "(empty message)";
return plainLines([
  "Incoming SMS reply from online booking page",
  "",
  `From: client ending ${last4}`,
  "",
  "Text message:",
  escapeHtml(cleanBody)
]);
}

/* === TELEGRAM QUEUE TRIGGER (GEN 2) === */

exports.telegramQueueCreated = onDocumentCreated(
  "TelegramQueue/{id}",
  async (event) => {
    if (TELEGRAM_NOTIFICATIONS_PAUSED) return;

    const snap = event.data;
    if (!snap) return;

    const ref = snap.ref;
    const data = snap.data() || {};

    if (data.status && data.status !== "pending") return;
    if (!data.message || typeof data.message !== "string") {
      await ref.set(
        {
          status: "skipped",
          skippedAt: FieldValue.serverTimestamp(),
          error: "Missing message"
        },
        { merge: true }
      );
      return;
    }

    try {
      await sendTelegram(data.message);

      await ref.set(
        {
          status: "sent",
          sentAt: FieldValue.serverTimestamp(),
          error: FieldValue.delete()
        },
        { merge: true }
      );
    } catch (error) {
      console.error("Telegram queue send error:", error);

      await ref.set(
        {
          status: "error",
          error: error && error.message ? error.message : String(error),
          failedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );
    }
  }
);


function getPhotoBucket() {
  return admin.storage().bucket(PHOTO_BUCKET_NAME);
}

function getPhotoReviewUrl(token) {
  return `${PHOTO_REVIEW_BASE_URL}?t=${encodeURIComponent(token)}`;
}

function sanitizePhotoName(name, index) {
  const clean = String(name || `photo-${index + 1}.jpg`)
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(0, 80);
  return clean || `photo-${index + 1}.jpg`;
}

function validatePhotoUploads(value) {
  const rawPhotos = Array.isArray(value) ? value.slice(0, MAX_PHOTO_UPLOADS) : [];
  return rawPhotos.map((photo, index) => {
    const dataUrl = String(photo?.dataUrl || "");
    const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!match) {
      throw new HttpsError("invalid-argument", "Invalid photo format.");
    }

    const buffer = Buffer.from(match[2], "base64");
    if (!buffer.length || buffer.length > MAX_PHOTO_BYTES) {
      throw new HttpsError("invalid-argument", "Photo is too large. Please upload a smaller photo.");
    }

    return {
      name: sanitizePhotoName(photo?.name, index),
      contentType: match[1],
      buffer,
      size: buffer.length
    };
  });
}

async function storeOnlineBookingPhotos({ photos, appointmentId, requestId, date, start }) {
  if (!photos.length) return null;

  const token = crypto.randomBytes(24).toString("base64url");
  const bucket = getPhotoBucket();
  const files = photos.map((photo, index) => {
    const extension = photo.contentType === "image/png" ? "png" : photo.contentType === "image/webp" ? "webp" : "jpg";
    return {
      path: `${PHOTO_STORAGE_PREFIX}/${token}/${index + 1}.${extension}`,
      name: photo.name, contentType: photo.contentType, size: photo.size
    };
  });
  const reviewUrl = getPhotoReviewUrl(token);
  await db.collection(PHOTO_COLLECTION).doc(token).set({
    token,
    appointmentId,
    requestId,
    status: "active",
    files,
    reviewUrl,
    createdAt: FieldValue.serverTimestamp(),
    retentionState: "scheduled_visit",
    retentionPolicyVersion: 4,
    expiresAt: Timestamp.fromMillis(getPhotoRetentionDeadlineMs({ date, start }))
  });

  try {
    for (const [index, file] of files.entries()) {
      await bucket.file(file.path).save(photos[index].buffer, {
        resumable: false,
        metadata: {
          contentType: file.contentType,
          cacheControl: "private, no-store, max-age=0",
          metadata: { originalName: file.name, appointmentId, requestId }
        }
      });
    }
  } catch (error) {
    await closePhotoReview(token, "abandoned").catch(cleanupError => {
      console.error("Incomplete photo upload cleanup will retry:", cleanupError.code || "unknown");
    });
    throw error;
  }

  return {
    token,
    url: reviewUrl,
    refs: files.map(file => ({ name: file.name, path: file.path, contentType: file.contentType, size: file.size }))
  };
}

async function deletePhotoFiles(files) {
  const bucket = getPhotoBucket();
  await Promise.all((files || []).map(async file => {
    if (!file?.path) return;
    await bucket.file(file.path).delete({ ignoreNotFound: true });
  }));
}

async function closePhotoReview(token, status) {
  if (!token) return;
  const ref = db.collection(PHOTO_COLLECTION).doc(token);
  const snap = await ref.get();
  if (!snap.exists) return;
  const data = snap.data() || {};
  await ref.update({ status: "deleting", expiresAt: Timestamp.now() });
  await deletePhotoFiles(data.files || []);
  await ref.set({
    status,
    closedAt: FieldValue.serverTimestamp(),
    filesDeletedAt: FieldValue.serverTimestamp(),
    expiresAt: FieldValue.delete(),
    files: FieldValue.delete()
  }, { merge: true });
}

async function readPhotoReviewFiles(files) {
  const bucket = getPhotoBucket();
  const photos = [];
  for (const file of files || []) {
    const [buffer] = await bucket.file(file.path).download();
    const contentType = file.contentType || "image/jpeg";
    photos.push({
      name: file.name || "photo.jpg",
      contentType,
      dataUrl: `data:${contentType};base64,${buffer.toString("base64")}`
    });
  }
  return photos;
}
exports.mutateAppointment = onCall(
  {
    region: "us-central1",
    memory: "512MiB",
    maxInstances: 10,
    secrets: [CLIENT_LOOKUP_PEPPER]
  },
  async (request) => {
    const actor = await getAuthorizedCalendarActor(request);
    const input = request.data || {};
    const mode = assertString(input.mode, "mode", { min: 3, max: 20 });
    if (!["create", "update", "confirm", "decline", "delete"].includes(mode)) {
      throw new HttpsError("invalid-argument", "Invalid appointment operation.");
    }

    const appointmentId = assertAppointmentToken(input.appointmentId, "appointmentId", { min: 12, max: 100 });
    const mutationId = assertAppointmentToken(input.mutationId, "mutationId", { min: 12, max: 100 });
    const form = mode === "delete" ? null : sanitizeAppointmentForm(input.appointment, actor);
    const expectedRevision = mode === "create" ? null : Number(input.expectedRevision);
    if (mode !== "create" && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
      throw new HttpsError("invalid-argument", "Invalid appointment revision.");
    }

    const appointmentRef = db.collection("appointments").doc(appointmentId);
    const privateAppointmentRef = db.collection(APPOINTMENT_PRIVATE_COLLECTION).doc(appointmentId);

    return db.runTransaction(async tx => {
      const appointmentSnap = await tx.get(appointmentRef);
      const before = appointmentSnap.exists ? appointmentSnap.data() : null;

      if (
        before &&
        before.lastMutationId === mutationId &&
        before.lastMutationMode === mode
      ) {
        return {
          ok: true,
          duplicate: true,
          appointmentId,
          revision: Number(before.revision) || 0,
          lastAction: before.lastAction || null,
          hasPrivateContact: before.hasPrivateContact === true
        };
      }

      if (mode === "create" && before) {
        throw new HttpsError("already-exists", "This appointment already exists.");
      }
      if (mode !== "create" && !before) {
        throw new HttpsError("not-found", "Appointment no longer exists.");
      }

      const currentRevision = Number(before?.revision) || 0;
      if (mode !== "create" && expectedRevision !== currentRevision) {
        throw new HttpsError(
          "aborted",
          "Appointment changed in another calendar. Reopen it and try again.",
          { reason: "stale-revision", currentRevision }
        );
      }

      const privateAppointmentSnap = before?.hasPrivateContact === true || before?.hasClientHistory === true
        ? await tx.get(privateAppointmentRef)
        : null;
      const beforePrivate = privateAppointmentSnap?.exists
        ? privateAppointmentSnap.data() || {}
        : null;

      let after = null;
      let lastAction = null;

      if (mode === "create") {
        after = {
          ...form,
          type: null,
          source: null,
          status: null,
          confirmedAt: null,
          confirmedBy: null,
          declinedAt: null,
          declinedBy: null,
          createdAt: FieldValue.serverTimestamp(),
          createdMutationId: mutationId
        };
        lastAction = "create";
      } else if (mode === "update") {
        if (isPendingAppointmentRequest(before)) {
          throw new HttpsError(
            "failed-precondition",
            isPendingDashRequest(before)
              ? "Use Confirm for this Dash Booking request."
              : "Use Confirm or Decline for this online request."
          );
        }

        const safeForm = actor.role === "manager"
          ? form
          : {
              ...form,
              groupTag: before.groupTag || null,
              phone: before.phone || null,
              phoneLookup: before.phoneLookup || null
            };
        after = { ...before, ...safeForm };

        if (isDeclinedOnlineRequest(before)) {
          after.type = "appointment";
          after.source = "online_booking";
          if (after.canceled === true) {
            after.status = "declined";
            after.cancelComment = after.cancelComment || "Online booking request declined";
          } else {
            after.status = "restored_after_decline";
            after.cancelComment = null;
          }
        }
        lastAction = getAppointmentSaveAction(before, after);
      } else if (mode === "confirm") {
        const confirmingDashRequest = isPendingDashRequest(before);
        if (!isPendingOnlineRequest(before) && !confirmingDashRequest) {
          throw new HttpsError("failed-precondition", "This online request is no longer pending.");
        }
        const safeForm = actor.role === "manager"
          ? form
          : {
              ...form,
              groupTag: before.groupTag || null,
              phone: before.phone || null,
              phoneLookup: before.phoneLookup || null
            };
        after = {
          ...before,
          ...safeForm,
          noShow: false,
          canceled: false,
          cancelComment: null,
          type: "appointment",
          source: confirmingDashRequest ? "dash_booking" : "online_booking",
          status: "confirmed",
          confirmedAt: FieldValue.serverTimestamp(),
          confirmedBy: actor.label,
          declinedAt: null,
          declinedBy: null
        };
        lastAction = confirmingDashRequest
          ? "dash_request_confirmed"
          : "online_request_confirmed";
      } else if (mode === "decline") {
        if (!isPendingOnlineRequest(before)) {
          throw new HttpsError("failed-precondition", "This online request is no longer pending.");
        }
        const safeForm = actor.role === "manager"
          ? form
          : {
              ...form,
              groupTag: before.groupTag || null,
              phone: before.phone || null,
              phoneLookup: before.phoneLookup || null
            };
        after = {
          ...before,
          ...safeForm,
          noShow: false,
          canceled: true,
          cancelComment: "Online booking request declined",
          type: "appointment",
          source: "online_booking",
          status: "declined",
          declinedAt: FieldValue.serverTimestamp(),
          declinedBy: actor.label
        };
        lastAction = "online_request_declined";
      } else {
        lastAction = "delete";
      }

      if (before?.hasPrivateContact === true && !beforePrivate) {
        throw new HttpsError("failed-precondition", "Private appointment contact is unavailable.");
      }

      const managerSubmittedPhone = actor.role === "manager"
        ? String(form?.phone || "").trim()
        : "";
      const normalizedManagerPhone = normalizePhone(managerSubmittedPhone);
      const isPrivateSchemaAppointment = Number(before?.privacySchemaVersion) >= CLIENT_SCHEMA_VERSION;
      const isLegacyOnlineActivation = Boolean(
        after &&
        !beforePrivate &&
        !isPrivateSchemaAppointment &&
        mode !== "delete" &&
        (before?.source === "online_booking" || before?.type === "online_booking_request")
      );
      const legacyOnlineActivationPhone = isLegacyOnlineActivation
        ? (actor.role === "manager" ? managerSubmittedPhone : String(before?.phone || ""))
        : "";
      const beforeHasPrivatePhone = Boolean(normalizePhone(
        beforePrivate?.phoneDisplay || beforePrivate?.phoneNormalized || ""
      ));
      const managerClearedPrivateContact = Boolean(
        after && actor.role === "manager" && beforeHasPrivatePhone && !managerSubmittedPhone
      );
      if (after && actor.role === "manager" && managerSubmittedPhone && !normalizedManagerPhone) {
        throw new HttpsError("invalid-argument", "Please enter a valid phone number.");
      }
      const shouldCreatePrivateContact = Boolean(
        after &&
        (
          (
            actor.role === "manager" &&
            normalizedManagerPhone
          ) ||
          normalizePhone(legacyOnlineActivationPhone)
        )
      );
      const shouldKeepPrivateContact = Boolean(beforeHasPrivatePhone && !managerClearedPrivateContact);
      const effectivePrivatePhone = actor.role === "manager"
        ? managerSubmittedPhone
        : (beforePrivate?.phoneDisplay || beforePrivate?.phoneNormalized || legacyOnlineActivationPhone);
      let clientIdentity = null;
      if (after && (shouldCreatePrivateContact || shouldKeepPrivateContact)) {
        clientIdentity = await planClientIdentityInTransaction({
          transaction: tx,
          db,
          FieldValue,
          pepper: getClientLookupPepper(),
          phone: effectivePrivatePhone,
          clientName: after.client,
          allowCreate: true,
          allowCloseNameMatch: true
        });
        if (!clientIdentity) {
          throw new HttpsError("invalid-argument", "A valid phone number is required for this client.");
        }
        after = stripPrivateAppointmentFields({
          ...after,
          privacySchemaVersion: CLIENT_SCHEMA_VERSION,
          hasPrivateContact: true,
          hasClientHistory: Boolean(clientIdentity.clientProfileId)
        });
      } else if (after && beforePrivate?.externalProvider && beforePrivate?.clientProfileId) {
        clientIdentity = identityFromPrivateData(beforePrivate);
        after = stripPrivateAppointmentFields({
          ...after,
          privacySchemaVersion: CLIENT_SCHEMA_VERSION,
          hasPrivateContact: false,
          hasClientHistory: Boolean(clientIdentity?.clientProfileId)
        });
      } else if (after && (mode === "create" || isPrivateSchemaAppointment || beforePrivate)) {
        after = stripPrivateAppointmentFields({
          ...after,
          privacySchemaVersion: CLIENT_SCHEMA_VERSION,
          hasPrivateContact: false,
          hasClientHistory: false
        });
      }

      const mustValidatePlacement = Boolean(
        appointmentUsesSchedule(after, ANYONE_ID) &&
        !hasSameScheduledPlacement(before, after)
      );

      let targetStaffRecord = null;
      if (after?.staffId && after.staffId !== ANYONE_ID && (mustValidatePlacement || clientIdentity)) {
        const targetStaffSnap = await tx.get(db.collection("staff").doc(after.staffId));
        targetStaffRecord = targetStaffSnap.exists
          ? { id: targetStaffSnap.id, ...targetStaffSnap.data() }
          : null;
        if (mustValidatePlacement && (!targetStaffRecord || targetStaffRecord.active === false)) {
          throw new HttpsError("failed-precondition", "Selected technician is not active.");
        }
      }

      if (mustValidatePlacement) {
        const offWorkSnap = await tx.get(db.collection("OffWork").where("date", "==", after.date));
        const weeklyOffSnap = await tx.get(db.collection("WeeklyOff").where("staffId", "==", after.staffId));
        const offWorkRecords = offWorkSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
        const weeklyOffRecords = weeklyOffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
        if (staffHasOffWork(
          offWorkRecords,
          weeklyOffRecords,
          after.staffId,
          after.date,
          Number(after.start),
          Number(after.start) + Number(after.duration)
        )) {
          throw new HttpsError(
            "failed-precondition",
            "This technician is off during the selected time.",
            { reason: "off-work" }
          );
        }
      }

      const scheduleStates = await loadAppointmentScheduleStates(tx, [before, after].filter(Boolean));
      updateAppointmentScheduleStates(scheduleStates, before, after, appointmentId);

      if (after && clientIdentity) {
        const excludeCurrentHistory = Boolean(
          before && !isPendingOnlineRequest(before) && !isDeclinedOnlineRequest(before)
        );
        const cachedClientSummary = excludeCurrentHistory
          ? null
          : getCachedProfileSummary(clientIdentity.profileData);
        const clientHistory = clientIdentity.clientProfileId && !cachedClientSummary
          ? await loadClientHistoryInTransaction(tx, db, clientIdentity.clientProfileId)
          : [];
        const clientSummary = cachedClientSummary || (
          clientHistory.length
            ? summarizeClientHistory(clientHistory.filter(record => (
                String(record.appointmentId || record.id || "") !== appointmentId
              )))
            : null
        );
        const serviceTextWasEdited = Boolean(
          before && String(before.note || "") !== String(after.note || "")
        );
        if (serviceTextWasEdited) after.selectedServices = [];
        const serviceInput = {
          selectedServices: serviceTextWasEdited
            ? []
            : (Array.isArray(after.selectedServices) ? after.selectedServices : []),
          serviceDetails: after.note || "",
          requestedGroups: getRequestedServiceGroups({
            selectedServices: Array.isArray(after.selectedServices) ? after.selectedServices : [],
            serviceDetails: after.note || ""
          })
        };
        const requestedServiceIntent = parseServiceIntent(serviceInput);
        const durationDecision = targetStaffRecord
          ? getBookingDurationDecision(serviceInput, targetStaffRecord, clientSummary)
          : null;
        const effectiveServiceIntent = durationDecision?.effectiveIntent ||
          applyHistoryPreferences(requestedServiceIntent, clientSummary);
        after.serviceIntent = effectiveServiceIntent;
        after.serviceFingerprint = getServiceFingerprint(effectiveServiceIntent);
        after.bookingStandardDuration = durationDecision?.standardDuration ||
          Number(after.bookingStandardDuration) ||
          Number(after.duration) ||
          null;
      }

      writeAppointmentScheduleStates(tx, scheduleStates);

      if (
        beforePrivate?.clientProfileId &&
        String(beforePrivate.clientProfileId) !== String(clientIdentity?.clientProfileId || "")
      ) {
        invalidateClientProfileSummary(
          tx,
          db,
          FieldValue,
          beforePrivate.clientProfileId
        );
      }

      if (mode === "delete") {
        tx.delete(appointmentRef);
        deleteClientAppointmentRecords(tx, db, appointmentId);
      } else {
        const nextRevision = currentRevision + 1;
        after.lastEditedBy = actor.label;
        after.lastAction = lastAction;
        after.lastActionAt = FieldValue.serverTimestamp();
        after.lastMutationId = mutationId;
        after.lastMutationMode = mode;
        after.revision = nextRevision;
        if (clientIdentity) applyClientIdentityPlan(tx, clientIdentity, FieldValue);
        tx.set(appointmentRef, after);
        if (clientIdentity) {
          writeClientAppointmentRecords(tx, {
            db,
            FieldValue,
            appointmentId,
            appointment: after,
            identity: clientIdentity
          });
        } else if (beforePrivate) {
          deleteClientAppointmentRecords(tx, db, appointmentId);
        }
      }

      return {
        ok: true,
        duplicate: false,
        appointmentId,
        revision: mode === "delete" ? currentRevision : currentRevision + 1,
        lastAction,
        hasPrivateContact: mode !== "delete" && Boolean(clientIdentity)
          ? Boolean(normalizePhone(clientIdentity.phoneDisplay || clientIdentity.phoneNormalized || ""))
          : false,
        hasClientHistory: mode !== "delete" && Boolean(clientIdentity?.clientProfileId)
      };
    });
  }
);

exports.addDashMonitorAppointment = onCall(
  {
    region: "us-central1",
    memory: "512MiB",
    maxInstances: 5
  },
  async (request) => {
    const actor = await getAuthorizedCalendarActor(request);
    const receiptId = assertAppointmentToken(request.data?.receiptId, "receiptId", { min: 12, max: 100 });
    const receiptRef = db.collection("dashIncomingReceipts").doc(receiptId);
    const receiptSnap = await receiptRef.get();
    if (!receiptSnap.exists) {
      throw new HttpsError("not-found", "This Dash Booking alert is no longer available.");
    }

    const receipt = receiptSnap.data() || {};
    const detail = receipt.detail || null;
    if (["canceled", "rescheduled"].includes(receipt.status)) {
      return { status: receipt.status };
    }
    if (!detail?.dashBookingId || !receipt.notificationKey) {
      throw new HttpsError("failed-precondition", "This Dash Booking alert cannot be added automatically.");
    }

    const [staffSnap, mappings] = await Promise.all([
      db.collection("staff").get(),
      loadDashMappings(db)
    ]);
    const staffRecords = [
      { id: ANYONE_ID, name: "Anyone", active: true },
      ...staffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }))
    ];
    const resolvedStaff = resolveLocalStaffForDashName(staffRecords, detail.staffName, mappings);
    if (!resolvedStaff) {
      return { status: "unmapped_staff" };
    }

    if (request.data?.preview === true) {
      const currentDetail = buildDashMonitorDetail(detail, resolvedStaff);
      const availability = await checkDashMonitorAvailability(db, currentDetail, resolvedStaff);
      if (!["available", "insufficient"].includes(availability.status)) {
        return { status: availability.status, message: DASH_AVAILABILITY_TEXT[availability.status] };
      }
      return {
        status: "draft",
        draft: {
          date: String(detail.date || ""),
          staffId: resolvedStaff.id,
          start: Number(detail.start),
          duration: currentDetail.duration,
          client: String(detail.client || ""),
          note: String(detail.service || ""),
          dashBookingId: String(detail.dashBookingId || "")
        }
      };
    }

    if (!request.data?.appointment) {
      throw new HttpsError("invalid-argument", "Save the appointment draft to add it to Calendar.");
    }
    let importDetail = detail;
    let importStaff = resolvedStaff;
    if (request.data?.appointment) {
      const form = sanitizeAppointmentForm(request.data.appointment, actor);
      const selectedStaff = staffRecords.find(record => (
        record.id === form.staffId && (record.id === ANYONE_ID || record.active !== false)
      ));
      if (!selectedStaff) {
        throw new HttpsError("failed-precondition", "Selected technician is not active.");
      }
      importStaff = selectedStaff;
      importDetail = {
        ...detail,
        date: form.date,
        staffId: selectedStaff.id,
        staffName: selectedStaff.name || detail.staffName,
        start: form.start,
        duration: form.duration,
        client: form.client,
        service: form.note,
        dashOriginDate: detail.date,
        dashOriginStart: detail.start,
        dashOriginDuration: Number(detail.dashOriginalDuration || detail.duration),
        dashOriginStaffName: detail.staffName
      };
    }
    const result = await importDashAppointment({
      db,
      FieldValue,
      Timestamp,
      item: {
        notificationKey: String(receipt.notificationKey),
        detail: importDetail
      },
      staffRecords,
      mappings,
      allowConflictRetry: true,
      localStaffOverride: importStaff,
      requestedByLabel: actor.label,
      requestedByKey: actor.staffId || actor.uid
    });

    if (result.status === "imported") return result;

    const messageUpdate = {
      dashImportStatus: result.status,
      dashImportRequestedBy: actor.label,
      dashImportRequestedAt: FieldValue.serverTimestamp()
    };
    if (result.status === "duplicate" && result.appointmentId) {
      messageUpdate.dashImportStatus = "imported";
      messageUpdate.title = "Dash Booking appointment already in Calendar";
      messageUpdate.body = buildDashMonitorOutcomeMessage(importDetail, "duplicate");
      messageUpdate.eventType = "dash_appointment_added";
      messageUpdate.entityType = "appointment";
      messageUpdate.entityId = result.appointmentId;
      messageUpdate.dashImportedAt = FieldValue.serverTimestamp();
    } else if (result.status === "conflict") {
      messageUpdate.title = "Dash Booking — no available time";
      messageUpdate.body = buildDashMonitorOutcomeMessage(importDetail, "conflict", result.reason);
      messageUpdate.eventType = "dash_appointment_conflict";
      messageUpdate.entityType = "dashBooking";
    }
    await Promise.all(["dash_monitor_", "dash_calendar_"].map(async prefix => {
      const ref = db.collection("staffMessages").doc(prefix + receiptId);
      if ((await ref.get()).exists) await ref.update(messageUpdate);
    }));

    return result;
  }
);

exports.managerGetAppointmentContact = onCall(
  {
    region: "us-central1",
    maxInstances: 10
  },
  async request => {
    await requireManagerActor(request);
    const appointmentId = assertAppointmentToken(
      request.data?.appointmentId,
      "appointmentId",
      { min: 12, max: 100 }
    );
    const [privateSnapshot, appointmentSnapshot] = await Promise.all([
      db.collection(APPOINTMENT_PRIVATE_COLLECTION).doc(appointmentId).get(),
      db.collection("appointments").doc(appointmentId).get()
    ]);
    if (!appointmentSnapshot.exists) {
      throw new HttpsError("not-found", "Appointment no longer exists.");
    }
    const privateData = privateSnapshot.exists ? privateSnapshot.data() || {} : {};
    const legacyData = appointmentSnapshot.data() || {};
    return {
      ok: true,
      appointmentId,
      phone: String(privateData.phoneDisplay || privateData.phoneNormalized || legacyData.phone || ""),
      hasPrivateContact: Boolean(normalizePhone(
        privateData.phoneDisplay || privateData.phoneNormalized || ""
      )),
      hasClientHistory: Boolean(privateData.clientProfileId)
    };
  }
);

function sortAppointmentsNewestFirst(left, right) {
  return String(right?.date || "").localeCompare(String(left?.date || "")) ||
    Number(right?.start || 0) - Number(left?.start || 0);
}

function serializeManagerLookupAppointment(appointment, phone) {
  return {
    ...stripPrivateAppointmentFields(appointment),
    id: String(appointment?.id || ""),
    phone: String(phone || "")
  };
}

function buildManagerPhoneProfiles(phoneClient, historyRecords, legacyAppointments) {
  const recordsByProfile = new Map();
  historyRecords.forEach(record => {
    const profileId = String(record?.clientProfileId || "");
    if (!profileId) return;
    if (!recordsByProfile.has(profileId)) recordsByProfile.set(profileId, []);
    recordsByProfile.get(profileId).push(record);
  });

  const profiles = (phoneClient?.profiles || []).map(profile => {
    const records = recordsByProfile.get(profile.id) || [];
    const latest = [...records].sort(sortAppointmentsNewestFirst)[0] || null;
    return {
      displayName: String(profile.displayName || ""),
      aliases: Array.isArray(profile.aliases) ? profile.aliases.map(String).slice(0, 12) : [],
      appointmentCount: records.length || Math.max(0, Number(profile.historyRecordCount) || 0),
      latestAppointment: latest ? buildManagerClientHistoryAppointment(latest) : null
    };
  });

  const knownNames = new Set(profiles.flatMap(profile => [
    normalizeClientName(profile.displayName),
    ...profile.aliases.map(normalizeClientName)
  ]).filter(Boolean));
  const legacyByName = new Map();
  legacyAppointments.forEach(appointment => {
    const displayName = String(appointment?.client || "").trim();
    const key = normalizeClientName(displayName);
    if (!key || knownNames.has(key)) return;
    const current = legacyByName.get(key) || { displayName, appointments: [] };
    current.appointments.push(appointment);
    legacyByName.set(key, current);
  });
  legacyByName.forEach(value => {
    const latest = [...value.appointments].sort(sortAppointmentsNewestFirst)[0] || null;
    profiles.push({
      displayName: value.displayName,
      aliases: [],
      appointmentCount: value.appointments.length,
      latestAppointment: latest ? buildManagerClientHistoryAppointment(latest) : null,
      legacy: true
    });
  });

  return profiles.sort((left, right) => (
    Number(right.appointmentCount || 0) - Number(left.appointmentCount || 0) ||
    String(left.displayName || "").localeCompare(String(right.displayName || ""))
  ));
}

exports.managerLookupClientByPhone = onCall(
  {
    region: "us-central1",
    maxInstances: 8,
    secrets: [CLIENT_LOOKUP_PEPPER]
  },
  async request => {
    await requireManagerActor(request);
    const submittedPhone = assertString(request.data?.phone, "phone", { min: 7, max: 30 });
    const phoneNormalized = normalizePhone(submittedPhone);
    if (!phoneNormalized) {
      throw new HttpsError("invalid-argument", "Please enter a complete phone number.");
    }
    const includeAppointments = request.data?.includeAppointments === true;
    const phoneDigits = normalizePhoneDigits(phoneNormalized);
    const phoneClient = await readPhoneClient({
      db,
      pepper: getClientLookupPepper(),
      phone: phoneNormalized
    });

    const historySnapshot = phoneClient && includeAppointments
      ? await db.collection(CLIENT_HISTORY_COLLECTION)
          .where("clientId", "==", phoneClient.clientId)
          .limit(120)
          .get()
      : null;
    const historyRecords = historySnapshot
      ? historySnapshot.docs.map(document => ({ id: document.id, ...document.data() }))
      : [];

    const legacyQueries = [];
    const shouldReadLegacyAppointments = includeAppointments || !phoneClient;
    if (shouldReadLegacyAppointments && phoneDigits) {
      legacyQueries.push(
        db.collection("appointments").where("phoneLookup", "==", phoneDigits).limit(120).get()
      );
    }
    const phoneVariants = buildPhoneLookupVariants(submittedPhone).slice(0, 10);
    if (shouldReadLegacyAppointments && phoneVariants.length) {
      legacyQueries.push(
        db.collection("appointments").where("phone", "in", phoneVariants).limit(120).get()
      );
    }
    const legacySnapshots = await Promise.all(legacyQueries);
    const legacyAppointmentsById = new Map();
    legacySnapshots.forEach(snapshot => snapshot.docs.forEach(document => {
      legacyAppointmentsById.set(document.id, { id: document.id, ...document.data() });
    }));
    const legacyAppointments = [...legacyAppointmentsById.values()];

    let appointments = [];
    if (includeAppointments) {
      const appointmentIds = [...new Set([
        ...historyRecords.map(record => record.appointmentId || record.id),
        ...legacyAppointments.map(appointment => appointment.id)
      ].map(String).filter(Boolean))].slice(0, 120);
      const appointmentsById = new Map(legacyAppointments.map(appointment => [appointment.id, appointment]));
      for (let index = 0; index < appointmentIds.length; index += 50) {
        const missingIds = appointmentIds
          .slice(index, index + 50)
          .filter(id => !appointmentsById.has(id));
        if (!missingIds.length) continue;
        const snapshots = await db.getAll(
          ...missingIds.map(id => db.collection("appointments").doc(id))
        );
        snapshots.forEach(snapshot => {
          if (snapshot.exists) appointmentsById.set(snapshot.id, { id: snapshot.id, ...snapshot.data() });
        });
      }
      const displayPhone = String(phoneClient?.client?.phoneDisplay || submittedPhone).trim();
      appointments = [...appointmentsById.values()]
        .sort(sortAppointmentsNewestFirst)
        .slice(0, 120)
        .map(appointment => serializeManagerLookupAppointment(
          appointment,
          appointment.hasPrivateContact === true ? displayPhone : (appointment.phone || displayPhone)
        ));
    }

    const profiles = buildManagerPhoneProfiles(phoneClient, historyRecords, legacyAppointments);
    return {
      ok: true,
      found: Boolean(phoneClient || legacyAppointments.length),
      phone: String(phoneClient?.client?.phoneDisplay || submittedPhone).trim(),
      hasPrivateClient: Boolean(phoneClient),
      profiles,
      appointments
    };
  }
);

exports.managerGetActivityLogContacts = onCall(
  {
    region: "us-central1",
    maxInstances: 6
  },
  async request => {
    await requireManagerActor(request);
    const logDate = assertDate(request.data?.logDate);
    const createdAtRange = getActivityLogCreatedAtSearchRange(logDate);
    const logSnapshot = await db.collection("activityLog")
      .where("createdAt", ">=", Timestamp.fromDate(createdAtRange.start))
      .where("createdAt", "<", Timestamp.fromDate(createdAtRange.end))
      .limit(ACTIVITY_LOG_PAGE_LIMIT + 1)
      .get();
    const appointmentIds = [...new Set(logSnapshot.docs
      .filter(document => {
        const createdAt = document.data()?.createdAt;
        return createdAt?.toDate && dateKeyInTimeZone(createdAt.toDate(), SALON_TIME_ZONE) === logDate;
      })
      .map(document => document.data() || {})
      .filter(entry => entry.entityType === "appointment")
      .map(entry => String(entry.entityId || ""))
      .filter(id => /^[A-Za-z0-9_-]{12,100}$/.test(id))
    )];
    const contacts = [];
    for (let index = 0; index < appointmentIds.length; index += 50) {
      const ids = appointmentIds.slice(index, index + 50);
      const snapshots = await db.getAll(
        ...ids.map(id => db.collection(APPOINTMENT_PRIVATE_COLLECTION).doc(id))
      );
      snapshots.forEach(snapshot => {
        if (!snapshot.exists) return;
        const data = snapshot.data() || {};
        contacts.push({
          appointmentId: snapshot.id,
          phone: String(data.phoneDisplay || data.phoneNormalized || "")
        });
      });
    }
    return { ok: true, logDate, contacts };
  }
);

exports.getStaffActivityLog = onCall(
  {
    region: "us-central1",
    maxInstances: 8
  },
  async request => {
    await getAuthorizedCalendarActor(request);
    const logDate = assertDate(request.data?.logDate);
    const createdAtRange = getActivityLogCreatedAtSearchRange(logDate);
    const logSnapshot = await db.collection("activityLog")
      .where("createdAt", ">=", Timestamp.fromDate(createdAtRange.start))
      .where("createdAt", "<", Timestamp.fromDate(createdAtRange.end))
      .limit(ACTIVITY_LOG_PAGE_LIMIT * 2 + 1)
      .get();
    const dailyDocuments = logSnapshot.docs.filter(document => {
      const createdAt = document.data()?.createdAt;
      return createdAt?.toDate && dateKeyInTimeZone(createdAt.toDate(), SALON_TIME_ZONE) === logDate;
    });
    const truncated = dailyDocuments.length > ACTIVITY_LOG_PAGE_LIMIT;
    const entries = dailyDocuments
      .map(serializeStaffActivityLogEntry)
      .filter(entry => isVisibleActivityLogEventType(entry.eventType))
      .slice(0, ACTIVITY_LOG_PAGE_LIMIT);
    return { ok: true, logDate, entries, truncated };
  }
);

function buildManagerClientHistoryAppointment(appointment) {
  const status = appointment.status === "declined"
    ? "Declined"
    : (appointment.noShow === true
        ? "No-show"
        : (appointment.canceled === true ? "Canceled" : ""));
  return {
    id: appointment.id,
    date: String(appointment.date || ""),
    start: Number(appointment.start) || 0,
    duration: Number(appointment.duration) || 0,
    staffId: String(appointment.staffId || ""),
    client: String(appointment.client || ""),
    note: String(appointment.note || ""),
    status,
    source: appointment.source === "online_booking" ? "online_booking" : "calendar"
  };
}

async function loadClientHistoryForPrivateIdentity(privateData, limit = 120) {
  const clientProfileId = String(privateData?.clientProfileId || "");
  const clientId = String(privateData?.clientId || "");
  const clientNameNormalized = normalizeClientName(privateData?.clientNameNormalized || "");
  if (!clientProfileId) return [];

  const identitySnapshot = clientId
    ? await db.collection(CLIENT_HISTORY_COLLECTION)
        .where("clientId", "==", clientId)
        .limit(limit)
        .get()
    : await db.collection(CLIENT_HISTORY_COLLECTION)
        .where("clientProfileId", "==", clientProfileId)
        .limit(limit)
        .get();

  return filterClientHistoryRecordsForIdentity(
    identitySnapshot.docs.map(document => ({ id: document.id, ...document.data() })),
    { clientProfileId, clientId, clientNameNormalized }
  );
}

exports.managerGetClientHistory = onCall(
  {
    region: "us-central1",
    maxInstances: 8
  },
  async request => {
    await requireManagerActor(request);
    const appointmentId = assertAppointmentToken(
      request.data?.appointmentId,
      "appointmentId",
      { min: 12, max: 100 }
    );
    const privateSnapshot = await db.collection(APPOINTMENT_PRIVATE_COLLECTION).doc(appointmentId).get();
    if (!privateSnapshot.exists || !privateSnapshot.data()?.clientProfileId) {
      return { ok: true, appointmentId, available: false, past: [], future: [], totalCount: 0 };
    }
    const privateData = privateSnapshot.data() || {};
    const historyRecords = await loadClientHistoryForPrivateIdentity(privateData);
    const appointmentIds = historyRecords
      .map(record => record.id)
      .filter(id => id !== appointmentId);
    const appointments = [];
    for (let index = 0; index < appointmentIds.length; index += 50) {
      const snapshots = await db.getAll(
        ...appointmentIds.slice(index, index + 50).map(id => db.collection("appointments").doc(id))
      );
      snapshots.forEach(snapshot => {
        if (snapshot.exists) appointments.push({ id: snapshot.id, ...snapshot.data() });
      });
    }
    const appointmentIdsLoaded = new Set(appointments.map(appointment => appointment.id));
    historyRecords.forEach(record => {
      const recordId = String(record.appointmentId || record.id || "");
      if (!recordId || appointmentIdsLoaded.has(recordId)) return;
      appointments.push({ id: recordId, ...record });
      appointmentIdsLoaded.add(recordId);
    });
    const today = getSalonNowParts().date;
    const past = appointments
      .filter(item => String(item.date || "") < today)
      .sort((left, right) => String(right.date).localeCompare(String(left.date)) || Number(right.start) - Number(left.start));
    const future = appointments
      .filter(item => String(item.date || "") >= today)
      .sort((left, right) => String(left.date).localeCompare(String(right.date)) || Number(left.start) - Number(right.start));
    const summary = summarizeClientHistory(historyRecords);
    return {
      ok: true,
      appointmentId,
      available: true,
      phone: String(privateData.phoneDisplay || privateData.phoneNormalized || ""),
      summary,
      past: past.slice(0, 10).map(buildManagerClientHistoryAppointment),
      future: future.slice(0, 10).map(buildManagerClientHistoryAppointment),
      totalCount: appointments.length
    };
  }
);

function getClientHistoryFallbackEventType(appointment) {
  if (appointment.status === "declined") return "online_request_declined";
  if (appointment.noShow === true) return "no_show";
  if (appointment.canceled === true) return "canceled";
  if (appointment.type === "online_booking_request" && appointment.status === "request") {
    return "online_request_created";
  }
  if (appointment.source === "dash_booking") return "dash_appointment_added";
  return "new_app";
}

function getTimestampMillis(value) {
  if (value?.toMillis) {
    const millis = Number(value.toMillis());
    return Number.isFinite(millis) ? millis : null;
  }
  return null;
}

function buildSafeClientHistoryAppointment(appointment, staffRecords) {
  return {
    id: String(appointment.id || ""),
    date: String(appointment.date || ""),
    start: Number(appointment.start) || 0,
    duration: Math.max(Number(appointment.duration) || 1, 1),
    staffId: String(appointment.staffId || ""),
    staffName: getStaffName(staffRecords, appointment.staffId),
    client: redactPhoneLikeText(appointment.client),
    note: redactPhoneLikeText(appointment.note),
    status: appointment.status === "declined"
      ? "Declined"
      : (appointment.noShow === true
          ? "No-show"
          : (appointment.canceled === true ? "Canceled" : "")),
    source: String(appointment.source || "calendar")
  };
}

// Role-aware, one-client-at-a-time history. Private collections remain
// inaccessible to browsers; phone is included only in the manager response.
exports.getAppointmentClientHistory = onCall(
  {
    region: "us-central1",
    maxInstances: 8
  },
  async request => {
    const actor = await getAuthorizedCalendarActor(request);
    if (!["manager", "staff"].includes(actor.role)) {
      throw new HttpsError("permission-denied", "Client History is available to managers and staff.");
    }

    const appointmentId = assertAppointmentToken(
      request.data?.appointmentId,
      "appointmentId",
      { min: 12, max: 100 }
    );
    const privateSnapshot = await db.collection(APPOINTMENT_PRIVATE_COLLECTION).doc(appointmentId).get();
    const privateData = privateSnapshot.exists ? privateSnapshot.data() || {} : {};
    const clientProfileId = String(privateData.clientProfileId || "");
    if (!clientProfileId) {
      return { ok: true, appointmentId, available: false, clientName: "", rows: [], appointments: [] };
    }

    const [historyRecords, staffSnapshot] = await Promise.all([
      loadClientHistoryForPrivateIdentity(privateData),
      db.collection("staff").get()
    ]);
    const staffRecords = staffSnapshot.docs.map(document => ({ id: document.id, ...document.data() }));
    const appointmentIds = [...new Set([
      appointmentId,
      ...historyRecords.map(record => String(record.appointmentId || record.id))
    ].filter(Boolean))];

    const appointments = [];
    for (let index = 0; index < appointmentIds.length; index += 50) {
      const snapshots = await db.getAll(
        ...appointmentIds.slice(index, index + 50).map(id => db.collection("appointments").doc(id))
      );
      snapshots.forEach(snapshot => {
        if (snapshot.exists) appointments.push({ id: snapshot.id, ...snapshot.data() });
      });
    }
    const appointmentsById = new Map(appointments.map(appointment => [appointment.id, appointment]));

    const logDocuments = [];
    for (let index = 0; index < appointmentIds.length; index += 30) {
      const ids = appointmentIds.slice(index, index + 30);
      if (!ids.length) continue;
      const snapshot = await db.collection("activityLog")
        .where("entityId", "in", ids)
        .limit(ACTIVITY_LOG_PAGE_LIMIT)
        .get();
      snapshot.docs.forEach(document => logDocuments.push(document));
    }

    const rows = logDocuments.map(document => {
      const entry = serializeStaffActivityLogEntry(document);
      const appointment = appointmentsById.get(entry.entityId);
      return {
        id: entry.id,
        appointmentId: entry.entityId,
        createdAtMillis: entry.createdAtMillis,
        appointmentDate: String(appointment?.date || entry.logDate || ""),
        appointmentStart: Number(appointment?.start) || 0,
        staffId: String(appointment?.staffId || entry.staffId || ""),
        staffName: appointment?.staffId
          ? getStaffName(staffRecords, appointment.staffId)
          : (entry.staffName || getStaffName(staffRecords, entry.staffId)),
        actorLabel: entry.actorLabel,
        actorKey: entry.actorKey,
        eventType: entry.eventType,
        details: entry.details || entry.service || redactPhoneLikeText(appointment?.note),
        source: entry.source || String(appointment?.source || "")
      };
    });

    const appointmentIdsWithLogs = new Set(rows.map(row => row.appointmentId));
    appointments.forEach(appointment => {
      if (appointmentIdsWithLogs.has(appointment.id)) return;
      rows.push({
        id: `appointment-${appointment.id}`,
        appointmentId: appointment.id,
        createdAtMillis: getTimestampMillis(appointment.lastActionAt) || getTimestampMillis(appointment.createdAt),
        appointmentDate: String(appointment.date || ""),
        appointmentStart: Number(appointment.start) || 0,
        staffId: String(appointment.staffId || ""),
        staffName: getStaffName(staffRecords, appointment.staffId),
        actorLabel: String(appointment.lastEditedBy || (appointment.source === "online_booking" ? "Online Booking" : "Calendar")),
        actorKey: String(appointment.source || "calendar"),
        eventType: getClientHistoryFallbackEventType(appointment),
        details: buildAppointmentLogDetails(appointment, staffRecords),
        source: String(appointment.source || "")
      });
    });

    rows.sort((left, right) => {
      const leftFallback = Date.parse(`${left.appointmentDate || "1970-01-01"}T00:00:00Z`) + left.appointmentStart * 15 * 60000;
      const rightFallback = Date.parse(`${right.appointmentDate || "1970-01-01"}T00:00:00Z`) + right.appointmentStart * 15 * 60000;
      return (right.createdAtMillis || rightFallback || 0) - (left.createdAtMillis || leftFallback || 0);
    });

    const safeAppointments = appointments
      .map(appointment => buildSafeClientHistoryAppointment(appointment, staffRecords))
      .sort((left, right) => String(right.date).localeCompare(String(left.date)) || right.start - left.start);
    const currentAppointment = appointmentsById.get(appointmentId) || appointments[0] || {};
    return {
      ok: true,
      appointmentId,
      available: true,
      clientName: redactPhoneLikeText(currentAppointment.client),
      ...(actor.role === "manager"
        ? { phone: String(privateData.phoneDisplay || privateData.phoneNormalized || "") }
        : {}),
      rows: rows.slice(0, ACTIVITY_LOG_PAGE_LIMIT),
      appointments: safeAppointments,
      totalCount: safeAppointments.length
    };
  }
);

exports.clientHistorySummaryUpdated = onDocumentWritten(
  {
    document: `${CLIENT_HISTORY_COLLECTION}/{appointmentId}`,
    region: "us-central1",
    maxInstances: 6
  },
  async event => {
    const before = event.data?.before?.exists ? event.data.before.data() || {} : {};
    const after = event.data?.after?.exists ? event.data.after.data() || {} : {};
    const profileIds = [...new Set([
      String(before.clientProfileId || ""),
      String(after.clientProfileId || "")
    ].filter(Boolean))];

    const afterUpdateTime = event.data?.after?.updateTime;
    const summaryEventMillis = afterUpdateTime?.toMillis
      ? afterUpdateTime.toMillis()
      : (Date.parse(String(event.time || "")) || Date.now());
    await Promise.all(profileIds.map(async clientProfileId => {
      const historySnapshot = await db.collection(CLIENT_HISTORY_COLLECTION)
        .where("clientProfileId", "==", clientProfileId)
        .limit(120)
        .get();
      const records = historySnapshot.docs.map(document => ({
        id: document.id,
        ...document.data()
      }));
      const profileRef = db.collection(CLIENT_PROFILE_COLLECTION).doc(clientProfileId);
      const summary = summarizeClientHistory(records);
      await db.runTransaction(async transaction => {
        const profileSnapshot = await transaction.get(profileRef);
        const previousEventMillis = Number(profileSnapshot.data()?.historySummaryEventMillis) || 0;
        const dirtyAt = profileSnapshot.data()?.historySummaryDirtyAt;
        const dirtyAtMillis = dirtyAt?.toMillis ? dirtyAt.toMillis() : 0;
        if (previousEventMillis > summaryEventMillis || dirtyAtMillis > summaryEventMillis) return;
        transaction.set(profileRef, {
          historySummaryVersion: CLIENT_SUMMARY_VERSION,
          historySummary: summary,
          historyRecordCount: records.length,
          historySummaryTruncated: historySnapshot.size >= 120,
          historySummaryEventMillis: summaryEventMillis,
          historySummaryDirtyAt: FieldValue.delete(),
          historySummaryUpdatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      });
    }));
  }
);

exports.auditAppointmentOverlaps = onCall(
  {
    region: "us-central1",
    maxInstances: 2
  },
  async (request) => {
    const actor = await getAuthorizedCalendarActor(request);
    if (actor.role !== "manager") {
      throw new HttpsError("permission-denied", "Only a manager can run the overlap audit.");
    }

    const input = request.data || {};
    const startDate = assertDate(input.startDate);
    const endDate = assertDate(input.endDate || input.startDate);
    const dayCount = Math.round((getLocalDate(endDate) - getLocalDate(startDate)) / 86400000) + 1;
    if (dayCount < 1 || dayCount > 31) {
      throw new HttpsError("invalid-argument", "Audit range must contain 1 to 31 days.");
    }

    const appointmentsSnap = await db.collection("appointments")
      .where("date", ">=", startDate)
      .where("date", "<=", endDate)
      .get();
    const appointments = appointmentsSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
    const groups = new Map();

    appointments
      .filter(appointment => appointmentUsesSchedule(appointment, ANYONE_ID))
      .forEach(appointment => {
        const key = getScheduleId(appointment.date, appointment.staffId);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(appointment);
      });

    const conflicts = [];
    for (const groupAppointments of groups.values()) {
      const sample = groupAppointments[0];
      const slots = buildScheduleSlots(groupAppointments, {
        date: sample.date,
        staffId: sample.staffId,
        anyoneId: ANYONE_ID
      });
      const collapsed = new Map();
      findScheduleOverlaps(slots).forEach(overlap => {
        const signature = overlap.appointmentIds.join("|");
        if (!collapsed.has(signature)) {
          collapsed.set(signature, {
            date: sample.date,
            staffId: sample.staffId,
            appointmentIds: overlap.appointmentIds,
            slots: []
          });
        }
        collapsed.get(signature).slots.push(Number(overlap.slotKey.replace("slot_", "")));
      });
      conflicts.push(...collapsed.values());
    }

    return {
      ok: true,
      startDate,
      endDate,
      scannedAppointments: appointments.length,
      conflictCount: conflicts.length,
      conflicts: conflicts.slice(0, 100),
      truncated: conflicts.length > 100
    };
  }
);

function getBookingManagementIdentity(input, { requireConsent = false } = {}) {
  const client = assertString(input?.client, "client", { min: 2, max: 80 });
  const phone = assertString(input?.phone, "phone", { min: 7, max: 30 });
  if (requireConsent && input?.consentAccepted !== true) {
    throw new HttpsError("invalid-argument", "Consent is required.");
  }

  const phoneDigits = normalizePhoneDigits(phone);
  const clientName = normalizeClientName(client);
  if (!phoneDigits) {
    throw new HttpsError("invalid-argument", "Please enter a valid phone number.");
  }
  if (!clientName) {
    throw new HttpsError("invalid-argument", "Please enter your name.");
  }

  return { client, phone, phoneDigits, clientName };
}

function getBookingVerificationIdentityId(phoneDigits, clientName) {
  return crypto
    .createHash("sha256")
    .update(`${phoneDigits}\n${clientName}`)
    .digest("hex");
}

function getBookingVerificationCodeSecret() {
  const secret = TWILIO_AUTH_TOKEN.value();
  if (!secret) {
    throw new HttpsError("unavailable", "Phone verification is temporarily unavailable.");
  }
  return secret;
}

function maskBookingPhone(phoneDigits) {
  return `••• ••• ${String(phoneDigits || "").slice(-4) || "0000"}`;
}

function isUpcomingOnlineAppointmentRecord(appointment, salonNow) {
  if (!appointment || appointment.canceled === true || appointment.noShow === true) return false;
  if (!["request", "confirmed"].includes(String(appointment.status || ""))) return false;
  if (appointment.source !== "online_booking" && appointment.type !== "online_booking_request") return false;
  const date = String(appointment.date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < salonNow.date) return false;
  if (date > salonNow.date) return true;
  const start = Number(appointment.start);
  if (!Number.isFinite(start) || start < 0) return true;
  return (8 * 60) + (start * 15) >= salonNow.minutes;
}

async function loadUpcomingAppointmentsForClient({ phone, phoneDigits, clientName, pepper = "", clientProfileId = "" }) {
  const phoneVariants = buildPhoneLookupVariants(phone || phoneDigits);
  const queries = [
    db.collection("appointments")
      .where("phoneLookup", "==", phoneDigits)
      .limit(75)
      .get()
  ];
  if (phoneVariants.length) {
    queries.push(
      db.collection("appointments")
        .where("phone", "in", phoneVariants)
        .limit(75)
        .get()
    );
  }

  const snapshots = await Promise.all(queries);
  const candidates = new Map();
  const privateIdentityAppointmentIds = new Set();
  snapshots.forEach(snapshot => {
    snapshot.docs.forEach(docSnap => {
      candidates.set(docSnap.id, { id: docSnap.id, ...docSnap.data() });
    });
  });

  let resolvedProfileId = String(clientProfileId || "");
  if (!resolvedProfileId && pepper) {
    const identity = await readClientIdentity({
      db,
      pepper,
      phone: phone || phoneDigits,
      clientName,
      allowCloseNameMatch: true
    });
    resolvedProfileId = String(identity?.profile?.id || "");
  }
  if (resolvedProfileId) {
    const historySnapshot = await db.collection(CLIENT_HISTORY_COLLECTION)
      .where("clientProfileId", "==", resolvedProfileId)
      .limit(75)
      .get();
    const appointmentIds = historySnapshot.docs.map(document => document.id);
    if (appointmentIds.length) {
      const appointmentSnapshots = await db.getAll(
        ...appointmentIds.map(id => db.collection("appointments").doc(id))
      );
      appointmentSnapshots.forEach(snapshot => {
        if (!snapshot.exists) return;
        privateIdentityAppointmentIds.add(snapshot.id);
        candidates.set(snapshot.id, { id: snapshot.id, ...snapshot.data() });
      });
    }
  }

  const salonNow = getSalonNowParts();
  return Array.from(candidates.values())
    .filter(appointment => privateIdentityAppointmentIds.has(appointment.id)
      ? isUpcomingOnlineAppointmentRecord(appointment, salonNow)
      : isUpcomingAppointmentForClient(appointment, {
          phoneDigits,
          clientName,
          today: salonNow.date,
          currentMinutes: salonNow.minutes
        }))
    .sort((left, right) => {
      const dateComparison = String(left.date || "").localeCompare(String(right.date || ""));
      return dateComparison || (Number(left.start) || 0) - (Number(right.start) || 0);
    });
}

function buildBookingManagementAppointment(appointment, staffRecords, salonNow = getSalonNowParts()) {
  const selectedServiceText = Array.isArray(appointment.selectedServices)
    ? appointment.selectedServices.map(item => String(item || "").trim()).filter(Boolean).join(", ")
    : "";
  const start = Number(appointment.start);
  const cancellationEligibility = getClientCancellationEligibility(appointment, {
    today: salonNow.date,
    currentMinutes: salonNow.minutes,
    minimumNoticeMinutes: CLIENT_CANCELLATION_MIN_NOTICE_MINUTES
  });
  return {
    id: appointment.id,
    status: appointment.status === "confirmed" ? "confirmed" : "request",
    date: String(appointment.date || ""),
    start: Number.isFinite(start) && start >= 0 ? start : null,
    time: Number.isFinite(start) && start >= 0 ? slotToTime(start) : "Morning",
    duration: Math.max(1, Number(appointment.duration) || 1),
    staffId: String(appointment.staffId || ""),
    requestedStaffId: String(appointment.requestedStaffId || appointment.staffId || ""),
    technician: getStaffName(staffRecords, appointment.staffId),
    service: String(appointment.note || selectedServiceText || "Service details not provided").trim().slice(0, 600),
    selectedServices: Array.isArray(appointment.selectedServices)
      ? appointment.selectedServices.map(item => String(item || "").trim()).filter(Boolean).slice(0, 12)
      : [],
    canCancel: cancellationEligibility.allowed,
    canReschedule: cancellationEligibility.allowed,
    cancellationMinimumNoticeMinutes: CLIENT_CANCELLATION_MIN_NOTICE_MINUTES
  };
}

exports.checkUpcomingAppointments = onCall(
  {
    region: "us-central1",
    maxInstances: 10,
    secrets: [CLIENT_LOOKUP_PEPPER]
  },
  async (request) => {
    const identity = getBookingManagementIdentity(request.data || {}, { requireConsent: true });
    const appointments = await loadUpcomingAppointmentsForClient({
      ...identity,
      pepper: getClientLookupPepper()
    });
    return {
      ok: true,
      hasUpcomingAppointments: appointments.length > 0
    };
  }
);

exports.sendOnlineBookingVerificationCode = onCall(
  {
    region: "us-central1",
    maxInstances: 10,
    secrets: [TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, CLIENT_LOOKUP_PEPPER]
  },
  async (request) => {
    const identity = getBookingManagementIdentity(request.data || {}, { requireConsent: true });
    const storedIdentity = await readClientIdentity({
      db,
      pepper: getClientLookupPepper(),
      phone: identity.phone,
      clientName: identity.clientName,
      allowCloseNameMatch: true
    });
    const appointments = await loadUpcomingAppointmentsForClient({
      ...identity,
      pepper: getClientLookupPepper(),
      clientProfileId: storedIdentity?.profile?.id || ""
    });
    if (!appointments.length) {
      throw new HttpsError("not-found", "No upcoming online booking appointments were found.");
    }

    const secret = getBookingVerificationCodeSecret();
    const nowMs = Date.now();
    const challengeRef = db.collection(BOOKING_VERIFICATION_COLLECTION).doc();
    const identityId = getBookingVerificationIdentityId(identity.phoneDigits, identity.clientName);
    const rateRef = db.collection(BOOKING_VERIFICATION_RATE_COLLECTION).doc(identityId);
    const code = crypto.randomInt(0, 1000000).toString().padStart(6, "0");
    const codeHash = buildVerificationCodeHash({ challengeId: challengeRef.id, code, secret });
    const expiresAtMs = nowMs + BOOKING_VERIFICATION_CODE_TTL_MS;
    const cleanupAtMs = nowMs + BOOKING_VERIFICATION_CLEANUP_TTL_MS;
    let challengeReserved = false;

    await db.runTransaction(async tx => {
      const rateSnap = await tx.get(rateRef);
      const decision = getVerificationRateDecision(rateSnap.exists ? rateSnap.data() : null, nowMs);
      if (!decision.allowed) {
        const message = decision.reason === "cooldown"
          ? `Please wait ${decision.retryAfterSeconds} seconds before requesting another code.`
          : "Too many verification codes were requested. Please try again later.";
        throw new HttpsError("resource-exhausted", message, {
          reason: decision.reason,
          retryAfterSeconds: decision.retryAfterSeconds
        });
      }

      tx.set(rateRef, {
        sendCount: decision.sendCount,
        windowStartedAt: Timestamp.fromMillis(decision.windowStartedAtMs),
        dailySendCount: decision.dailySendCount,
        dailyWindowStartedAt: Timestamp.fromMillis(decision.dailyWindowStartedAtMs),
        lastSentAt: Timestamp.fromMillis(decision.lastSentAtMs),
        latestChallengeId: challengeRef.id,
        cleanupAt: Timestamp.fromMillis(cleanupAtMs)
      }, { merge: true });
      tx.set(challengeRef, {
        identityId,
        clientId: storedIdentity?.clientId || null,
        clientProfileId: storedIdentity?.profile?.id || null,
        phoneDigits: identity.phoneDigits,
        clientName: identity.clientName,
        codeHash,
        attempts: 0,
        status: "sending",
        createdAt: FieldValue.serverTimestamp(),
        expiresAt: Timestamp.fromMillis(expiresAtMs),
        cleanupAt: Timestamp.fromMillis(cleanupAtMs)
      });
    });
    challengeReserved = true;

    try {
      const result = await sendSmsViaTwilio({
        to: normalizePhoneToE164(identity.phoneDigits),
        body: `Rose's Nails verification code: ${code}. It expires in 10 minutes. Do not share this code.`
      });
      if (result?.skipped) {
        throw new Error(result.reason || "twilio_not_configured");
      }

      await challengeRef.set({
        status: "active",
        sentAt: FieldValue.serverTimestamp(),
        providerMessageId: result?.providerMessageId || null
      }, { merge: true });

      return {
        ok: true,
        challengeId: challengeRef.id,
        maskedPhone: maskBookingPhone(identity.phoneDigits),
        expiresInSeconds: Math.floor(BOOKING_VERIFICATION_CODE_TTL_MS / 1000)
      };
    } catch (error) {
      if (challengeReserved) {
        await challengeRef.set({
          status: "failed",
          failedAt: FieldValue.serverTimestamp(),
          codeHash: FieldValue.delete()
        }, { merge: true }).catch(() => null);
      }
      console.error("Online booking verification SMS failed", {
        challengeId: challengeRef.id,
        phoneLast4: getPhoneLast4(identity.phoneDigits),
        error: error && error.message ? error.message : String(error)
      });
      throw new HttpsError("unavailable", "We could not send a verification code right now. Please try again.");
    }
  }
);

exports.verifyOnlineBookingCode = onCall(
  {
    region: "us-central1",
    maxInstances: 10,
    secrets: [TWILIO_AUTH_TOKEN, CLIENT_LOOKUP_PEPPER]
  },
  async (request) => {
    const input = request.data || {};
    const challengeId = assertAppointmentToken(input.challengeId, "challengeId", { min: 12, max: 100 });
    const code = assertString(input.code, "code", { min: 6, max: 6 });
    if (!/^\d{6}$/.test(code)) {
      throw new HttpsError("invalid-argument", "Enter the six-digit verification code.");
    }

    const secret = getBookingVerificationCodeSecret();
    const challengeRef = db.collection(BOOKING_VERIFICATION_COLLECTION).doc(challengeId);
    const sessionToken = crypto.randomBytes(32).toString("base64url");
    const sessionTokenHash = buildSessionTokenHash(sessionToken);
    const nowMs = Date.now();
    const sessionExpiresAtMs = nowMs + BOOKING_VERIFICATION_SESSION_TTL_MS;

    const verification = await db.runTransaction(async tx => {
      const challengeSnap = await tx.get(challengeRef);
      if (!challengeSnap.exists) return { ok: false, reason: "expired" };

      const challenge = challengeSnap.data() || {};
      const rateRef = challenge.identityId
        ? db.collection(BOOKING_VERIFICATION_RATE_COLLECTION).doc(String(challenge.identityId))
        : null;
      const rateSnap = rateRef ? await tx.get(rateRef) : null;
      if (!rateSnap?.exists || rateSnap.data()?.latestChallengeId !== challengeId) {
        tx.set(challengeRef, {
          status: "superseded",
          supersededAt: FieldValue.serverTimestamp(),
          codeHash: FieldValue.delete()
        }, { merge: true });
        return { ok: false, reason: "expired" };
      }

      const expiresAtMs = challenge.expiresAt?.toMillis ? challenge.expiresAt.toMillis() : 0;
      if (challenge.status !== "active" || !expiresAtMs || expiresAtMs <= nowMs) {
        if (challenge.status === "active") {
          tx.set(challengeRef, {
            status: "expired",
            expiredAt: FieldValue.serverTimestamp(),
            codeHash: FieldValue.delete()
          }, { merge: true });
        }
        return { ok: false, reason: "expired" };
      }

      const attempts = Math.max(0, Number(challenge.attempts) || 0);
      if (attempts >= BOOKING_VERIFICATION_MAX_ATTEMPTS) {
        return { ok: false, reason: "locked" };
      }

      const submittedHash = buildVerificationCodeHash({ challengeId, code, secret });
      if (!secureHashesEqual(challenge.codeHash, submittedHash)) {
        const nextAttempts = attempts + 1;
        tx.set(challengeRef, {
          attempts: nextAttempts,
          lastAttemptAt: FieldValue.serverTimestamp(),
          status: nextAttempts >= BOOKING_VERIFICATION_MAX_ATTEMPTS ? "locked" : "active",
          ...(nextAttempts >= BOOKING_VERIFICATION_MAX_ATTEMPTS
            ? { codeHash: FieldValue.delete(), lockedAt: FieldValue.serverTimestamp() }
            : {})
        }, { merge: true });
        return {
          ok: false,
          reason: nextAttempts >= BOOKING_VERIFICATION_MAX_ATTEMPTS ? "locked" : "incorrect"
        };
      }

      tx.set(challengeRef, {
        status: "verified",
        verifiedAt: FieldValue.serverTimestamp(),
        codeHash: FieldValue.delete(),
        sessionTokenHash,
        sessionExpiresAt: Timestamp.fromMillis(sessionExpiresAtMs),
        cleanupAt: Timestamp.fromMillis(sessionExpiresAtMs + BOOKING_VERIFICATION_CLEANUP_TTL_MS)
      }, { merge: true });

      return {
        ok: true,
        phoneDigits: String(challenge.phoneDigits || ""),
        clientName: String(challenge.clientName || ""),
        clientId: String(challenge.clientId || ""),
        clientProfileId: String(challenge.clientProfileId || "")
      };
    });

    if (!verification.ok) {
      const message = verification.reason === "incorrect"
        ? "The verification code is incorrect. Please try again."
        : "This verification code has expired or can no longer be used. Please send a new code.";
      throw new HttpsError(
        verification.reason === "incorrect" ? "unauthenticated" : "failed-precondition",
        message,
        { reason: verification.reason }
      );
    }

    const appointments = await loadUpcomingAppointmentsForClient({
      phone: verification.phoneDigits,
      phoneDigits: verification.phoneDigits,
      clientName: verification.clientName,
      clientProfileId: verification.clientProfileId || "",
      pepper: getClientLookupPepper()
    });
    const staffSnap = await db.collection("staff").get();
    const staffRecords = staffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
    const salonNow = getSalonNowParts();

    return {
      ok: true,
      challengeId,
      sessionToken,
      sessionExpiresAt: new Date(sessionExpiresAtMs).toISOString(),
      appointments: appointments.map(appointment => (
        buildBookingManagementAppointment(appointment, staffRecords, salonNow)
      ))
    };
  }
);

exports.cancelOnlineBookingAppointment = onCall(
  {
    region: "us-central1",
    maxInstances: 10
  },
  async (request) => {
    const input = request.data || {};
    const challengeId = assertAppointmentToken(input.challengeId, "challengeId", { min: 12, max: 100 });
    const sessionToken = assertAppointmentToken(input.sessionToken, "sessionToken", { min: 32, max: 200 });
    const appointmentId = assertAppointmentToken(input.appointmentId, "appointmentId", { min: 12, max: 100 });
    const clientComment = normalizeOptionalText(
      input.comment,
      "comment",
      MAX_CLIENT_CANCELLATION_COMMENT
    ) || "";
    const challengeRef = db.collection(BOOKING_VERIFICATION_COLLECTION).doc(challengeId);
    const appointmentRef = db.collection("appointments").doc(appointmentId);
    const privateAppointmentRef = db.collection(APPOINTMENT_PRIVATE_COLLECTION).doc(appointmentId);
    const clientSmsRef = db.collection(SMS_QUEUE_COLLECTION).doc();
    const clientEmailRef = db.collection(EMAIL_QUEUE_COLLECTION).doc();
    const logRef = db.collection("activityLog").doc();
    const staffMessageRef = db.collection("staffMessages").doc();
    const sessionTokenHash = buildSessionTokenHash(sessionToken);
    const salonNow = getSalonNowParts();
    const nowMs = Date.now();
    const mutationId = `online_cancel_${crypto.randomBytes(12).toString("base64url")}`;

    return db.runTransaction(async tx => {
      const challengeSnap = await tx.get(challengeRef);
      if (!challengeSnap.exists) {
        throw new HttpsError("unauthenticated", "Your secure session has expired. Please verify your phone again.");
      }
      const challenge = challengeSnap.data() || {};
      const sessionExpiresAtMs = challenge.sessionExpiresAt?.toMillis ? challenge.sessionExpiresAt.toMillis() : 0;
      if (
        challenge.status !== "verified" ||
        !sessionExpiresAtMs ||
        sessionExpiresAtMs <= nowMs ||
        !secureHashesEqual(challenge.sessionTokenHash, sessionTokenHash)
      ) {
        throw new HttpsError("unauthenticated", "Your secure session has expired. Please verify your phone again.");
      }

      const appointmentSnap = await tx.get(appointmentRef);
      if (!appointmentSnap.exists) {
        throw new HttpsError("not-found", "This appointment is no longer available.");
      }
      const before = appointmentSnap.data() || {};
      const privateAppointmentSnap = before.hasPrivateContact === true
        ? await tx.get(privateAppointmentRef)
        : null;
      const privateAppointment = privateAppointmentSnap?.exists
        ? privateAppointmentSnap.data() || {}
        : null;
      const previouslyManagedIds = Array.isArray(challenge.managedAppointmentIds)
        ? challenge.managedAppointmentIds
        : [];
      if (
        before.canceled === true &&
        before.lastMutationMode === "online_client_cancel" &&
        previouslyManagedIds.includes(appointmentId)
      ) {
        return {
          ok: true,
          duplicate: true,
          appointmentId,
          comment: before.cancelComment || buildClientCancellationRecordComment("")
        };
      }
      const linkedPrivateAppointment = Boolean(
        privateAppointment?.clientProfileId &&
        challenge.clientProfileId &&
        String(privateAppointment.clientProfileId) === String(challenge.clientProfileId) &&
        isUpcomingOnlineAppointmentRecord(before, salonNow)
      );
      const linkedLegacyAppointment = !privateAppointment && isUpcomingAppointmentForClient(before, {
        phoneDigits: String(challenge.phoneDigits || ""),
        clientName: String(challenge.clientName || ""),
        today: salonNow.date,
        currentMinutes: salonNow.minutes
      });
      if (!linkedPrivateAppointment && !linkedLegacyAppointment) {
        throw new HttpsError("failed-precondition", "This appointment is no longer available to manage.");
      }

      const emailContactRef = db.collection(BOOKING_EMAIL_CONTACT_COLLECTION)
        .doc(String(before.onlineBookingGroupId || appointmentId));
      const emailContactSnap = await tx.get(emailContactRef);
      const emailContact = emailContactSnap.exists ? emailContactSnap.data() || {} : {};
      const emailContactExpiresAtMs = emailContact.expiresAt?.toMillis
        ? emailContact.expiresAt.toMillis()
        : 0;
      const notificationEmail = emailContact.status === "active" && emailContact.email &&
        (!emailContactExpiresAtMs || emailContactExpiresAtMs > nowMs)
        ? String(emailContact.email)
        : "";
      const notificationPhone = privateAppointment?.phoneDisplay ||
        privateAppointment?.phoneNormalized ||
        String(challenge.phoneDigits || "") ||
        before.phone ||
        "";

      const cancellationEligibility = getClientCancellationEligibility(before, {
        today: salonNow.date,
        currentMinutes: salonNow.minutes,
        minimumNoticeMinutes: CLIENT_CANCELLATION_MIN_NOTICE_MINUTES
      });
      if (!cancellationEligibility.allowed) {
        throw new HttpsError(
          "failed-precondition",
          "Online cancellation is available until 3 hours before the appointment. Please call the salon at 780-406-6767."
        );
      }

      const staffSnap = await tx.get(db.collection("staff"));
      const staffRecords = staffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
      const cancellationState = getClientCancellationRecordState(before);
      const cancellationComment = buildClientCancellationRecordComment(clientComment);
      const after = {
        ...before,
        ...cancellationState,
        cancelComment: cancellationComment,
        clientCancellationComment: clientComment || null,
        canceledAt: FieldValue.serverTimestamp(),
        canceledBy: "Online Booking Client",
        lastEditedBy: "Online Booking Client",
        lastAction: "cancel",
        lastActionAt: FieldValue.serverTimestamp(),
        lastMutationId: mutationId,
        lastMutationMode: "online_client_cancel",
        revision: (Number(before.revision) || 0) + 1
      };

      const scheduleStates = await loadAppointmentScheduleStates(tx, [before, after]);
      updateAppointmentScheduleStates(scheduleStates, before, after, appointmentId);

      writeAppointmentScheduleStates(tx, scheduleStates);
      tx.set(appointmentRef, after);
      if (privateAppointment) {
        writeClientAppointmentRecords(tx, {
          db,
          FieldValue,
          appointmentId,
          appointment: after,
          identity: {
            clientId: privateAppointment.clientId,
            clientProfileId: privateAppointment.clientProfileId,
            phoneNormalized: privateAppointment.phoneNormalized,
            phoneDisplay: privateAppointment.phoneDisplay,
            phoneLast4: privateAppointment.phoneLast4,
            phoneKey: privateAppointment.phoneHash
          }
        });
      }
      tx.set(logRef, {
        createdAt: FieldValue.serverTimestamp(),
        logDate: salonNow.date,
        actorLabel: "Online Booking",
        actorKey: "online_booking",
        staffId: before.staffId,
        eventType: "online_client_canceled",
        entityType: "appointment",
        entityId: appointmentId,
        client: before.client,
        phone: before.hasPrivateContact === true ? null : (before.phone || null),
        service: before.note || "",
        details: `${buildAppointmentLogDetails(before, staffRecords)}; canceled; ${cancellationComment}`,
        source: "online_booking"
      });

      const staffName = getStaffName(staffRecords, before.staffId);
      const message = buildClientCancellationStaffMessage({
        client: before.client,
        staffName,
        clientComment
      });
      tx.set(staffMessageRef, buildCanonicalStaffMessageDoc({
        message,
        eventType: "canceled",
        entityType: "appointment",
        entityId: appointmentId,
        staffId: before.staffId,
        staffName,
        staffRecords,
        importantToAllStaff: before.requestedStaffId === ANYONE_ID || before.autoAssignedFromAnyone === true,
        source: "online_booking",
        messageGroupId: `online-booking-cancel-${appointmentId}`
      }));
      if (before.smsConsent !== false) {
        tx.set(clientSmsRef, buildBookingSmsQueueDoc({
          eventType: "booking_canceled",
          appointmentId,
          appointmentData: { ...before, phone: notificationPhone },
          staffRecords
        }));
      }
      if (notificationEmail) {
        tx.set(clientEmailRef, buildBookingEmailQueueDoc({
          eventType: "booking_canceled",
          appointmentId,
          appointmentData: before,
          staffRecords,
          email: notificationEmail
        }));
      }
      if (emailContactSnap.exists) tx.delete(emailContactRef);
      tx.set(challengeRef, {
        sessionLastUsedAt: FieldValue.serverTimestamp(),
        managedAppointmentIds: FieldValue.arrayUnion(appointmentId)
      }, { merge: true });

      return {
        ok: true,
        appointmentId,
        comment: cancellationComment
      };
    });
  }
);

exports.rescheduleOnlineBookingAppointment = onCall(
  {
    region: "us-central1",
    maxInstances: 10
  },
  async (request) => {
    const input = request.data || {};
    const challengeId = assertAppointmentToken(input.challengeId, "challengeId", { min: 12, max: 100 });
    const sessionToken = assertAppointmentToken(input.sessionToken, "sessionToken", { min: 32, max: 200 });
    const appointmentId = assertAppointmentToken(input.appointmentId, "appointmentId", { min: 12, max: 100 });
    const date = assertDate(input.date);
    const start = assertSlot(input.start);
    const staffId = assertString(input.staffId, "staffId", { min: 1, max: 80 });
    if (staffId === ANYONE_ID) {
      throw new HttpsError("invalid-argument", "Please select a technician for the rescheduled appointment.");
    }

    const challengeRef = db.collection(BOOKING_VERIFICATION_COLLECTION).doc(challengeId);
    const appointmentRef = db.collection("appointments").doc(appointmentId);
    const privateAppointmentRef = db.collection(APPOINTMENT_PRIVATE_COLLECTION).doc(appointmentId);
    const clientSmsRef = db.collection(SMS_QUEUE_COLLECTION).doc();
    const clientEmailRef = db.collection(EMAIL_QUEUE_COLLECTION).doc();
    const logRef = db.collection("activityLog").doc();
    const staffMessageRef = db.collection("staffMessages").doc();
    const sessionTokenHash = buildSessionTokenHash(sessionToken);
    const salonNow = getSalonNowParts();
    const nowMs = Date.now();
    const mutationId = `online_reschedule_${crypto.randomBytes(12).toString("base64url")}`;

    return db.runTransaction(async tx => {
      const challengeSnap = await tx.get(challengeRef);
      if (!challengeSnap.exists) {
        throw new HttpsError("unauthenticated", "Your secure session has expired. Please verify your phone again.");
      }
      const challenge = challengeSnap.data() || {};
      const sessionExpiresAtMs = challenge.sessionExpiresAt?.toMillis ? challenge.sessionExpiresAt.toMillis() : 0;
      if (
        challenge.status !== "verified" ||
        !sessionExpiresAtMs ||
        sessionExpiresAtMs <= nowMs ||
        !secureHashesEqual(challenge.sessionTokenHash, sessionTokenHash)
      ) {
        throw new HttpsError("unauthenticated", "Your secure session has expired. Please verify your phone again.");
      }

      const appointmentSnap = await tx.get(appointmentRef);
      if (!appointmentSnap.exists) throw new HttpsError("not-found", "This appointment is no longer available.");
      const before = appointmentSnap.data() || {};
      const privateAppointmentSnap = before.hasPrivateContact === true
        ? await tx.get(privateAppointmentRef)
        : null;
      const privateAppointment = privateAppointmentSnap?.exists ? privateAppointmentSnap.data() || {} : null;
      const linkedPrivateAppointment = Boolean(
        privateAppointment?.clientProfileId &&
        challenge.clientProfileId &&
        String(privateAppointment.clientProfileId) === String(challenge.clientProfileId) &&
        isUpcomingOnlineAppointmentRecord(before, salonNow)
      );
      const linkedLegacyAppointment = !privateAppointment && isUpcomingAppointmentForClient(before, {
        phoneDigits: String(challenge.phoneDigits || ""),
        clientName: String(challenge.clientName || ""),
        today: salonNow.date,
        currentMinutes: salonNow.minutes
      });
      if (!linkedPrivateAppointment && !linkedLegacyAppointment) {
        throw new HttpsError("failed-precondition", "This appointment is no longer available to manage.");
      }

      const emailContactRef = db.collection(BOOKING_EMAIL_CONTACT_COLLECTION)
        .doc(String(before.onlineBookingGroupId || appointmentId));
      const emailContactSnap = await tx.get(emailContactRef);
      const emailContact = emailContactSnap.exists ? emailContactSnap.data() || {} : {};
      const emailContactExpiresAtMs = emailContact.expiresAt?.toMillis
        ? emailContact.expiresAt.toMillis()
        : 0;
      const notificationEmail = emailContact.status === "active" && emailContact.email &&
        (!emailContactExpiresAtMs || emailContactExpiresAtMs > nowMs)
        ? String(emailContact.email)
        : "";
      const notificationPhone = privateAppointment?.phoneDisplay ||
        privateAppointment?.phoneNormalized ||
        String(challenge.phoneDigits || "") ||
        before.phone ||
        "";

      const eligibility = getClientCancellationEligibility(before, {
        today: salonNow.date,
        currentMinutes: salonNow.minutes,
        minimumNoticeMinutes: CLIENT_CANCELLATION_MIN_NOTICE_MINUTES
      });
      if (!eligibility.allowed) {
        throw new HttpsError(
          "failed-precondition",
          "Online rescheduling is available until 3 hours before the appointment. Please call the salon at 780-406-6767."
        );
      }

      const staffSnap = await tx.get(db.collection("staff"));
      const staffRecords = getActiveStaffRecords(staffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() })));
      const selectedStaff = staffRecords.find(staff => staff.id === staffId && staff.bookingEnabled !== false);
      if (!selectedStaff) throw new HttpsError("failed-precondition", "Selected technician is not available.");
      const requestedGroups = getRequestedServiceGroups({
        selectedServices: before.selectedServices,
        serviceDetails: before.note,
        serviceGroups: before.serviceGroups
      });
      if (!staffCanDoServiceGroups(selectedStaff, requestedGroups)) {
        throw new HttpsError("failed-precondition", "Selected technician does not provide one of the requested services.");
      }

      const duration = Math.max(1, Number(before.duration) || 1);
      if (!isBookableOnlineStart({ date, start, duration })) {
        throw new HttpsError("failed-precondition", "Please choose another available time.");
      }
      const appointmentsSnap = await tx.get(db.collection("appointments").where("date", "==", date));
      const appointments = appointmentsSnap.docs
        .filter(docSnap => docSnap.id !== appointmentId)
        .map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
      const offWorkSnap = await tx.get(db.collection("OffWork").where("date", "==", date));
      const weeklyOffSnap = await tx.get(db.collection("WeeklyOff"));
      if (!realStaffAvailable({
        staffId,
        date,
        start,
        end: start + duration,
        appointments,
        offWorkRecords: offWorkSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() })),
        weeklyOffRecords: weeklyOffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }))
      })) {
        throw new HttpsError("already-exists", "This time is no longer available.");
      }

      const after = {
        ...before,
        date,
        start,
        staffId,
        requestedStaffId: staffId,
        autoAssignedFromAnyone: false,
        anyoneAssignedStaffId: null,
        lastEditedBy: "Online Booking Client",
        lastAction: "move",
        lastActionAt: FieldValue.serverTimestamp(),
        lastMutationId: mutationId,
        lastMutationMode: "online_client_reschedule",
        revision: (Number(before.revision) || 0) + 1
      };
      const scheduleStates = await loadAppointmentScheduleStates(tx, [before, after]);
      updateAppointmentScheduleStates(scheduleStates, before, after, appointmentId);
      writeAppointmentScheduleStates(tx, scheduleStates);
      tx.set(appointmentRef, after);
      if (privateAppointment) {
        writeClientAppointmentRecords(tx, {
          db,
          FieldValue,
          appointmentId,
          appointment: after,
          identity: {
            clientId: privateAppointment.clientId,
            clientProfileId: privateAppointment.clientProfileId,
            phoneNormalized: privateAppointment.phoneNormalized,
            phoneDisplay: privateAppointment.phoneDisplay,
            phoneLast4: privateAppointment.phoneLast4,
            phoneKey: privateAppointment.phoneHash
          }
        });
      }

      const oldStaffName = getStaffName(staffRecords, before.staffId);
      const newStaffName = getStaffName(staffRecords, staffId);
      const changeDetails = [
        `date ${before.date} -> ${date}`,
        `time ${slotToTime(Number(before.start) || 0)} -> ${slotToTime(start)}`,
        `staff ${oldStaffName} -> ${newStaffName}`,
        `duration ${duration * 15} min`
      ].join("; ");
      tx.set(logRef, {
        createdAt: FieldValue.serverTimestamp(),
        logDate: salonNow.date,
        actorLabel: "Online Booking",
        actorKey: "online_booking",
        staffId,
        staffName: newStaffName,
        eventType: "online_client_moved",
        entityType: "appointment",
        entityId: appointmentId,
        client: before.client,
        phone: before.hasPrivateContact === true ? null : (before.phone || null),
        service: before.note || "",
        details: `Client rescheduled online; changed: ${changeDetails}`,
        source: "online_booking"
      });

      const message = `Online appointment for ${before.client || "Client"} was rescheduled by the client from ${formatDate(before.date)} at ${slotToTime(Number(before.start) || 0)} with ${oldStaffName} to ${formatDate(date)} at ${slotToTime(start)} with ${newStaffName}.`;
      const staffMessage = buildCanonicalStaffMessageDoc({
        message,
        eventType: "moved",
        entityType: "appointment",
        entityId: appointmentId,
        staffId,
        staffName: newStaffName,
        staffRecords,
        source: "online_booking",
        messageGroupId: `online-booking-reschedule-${appointmentId}-${mutationId}`
      });
      staffMessage.importantStaffIds = [...new Set([before.staffId, staffId].filter(id => id && id !== ANYONE_ID))];
      tx.set(staffMessageRef, staffMessage);
      if (before.smsConsent !== false) {
        tx.set(clientSmsRef, buildBookingSmsQueueDoc({
          eventType: "booking_rescheduled",
          appointmentId,
          appointmentData: { ...after, phone: notificationPhone },
          previousAppointmentData: before,
          staffRecords
        }));
      }
      if (notificationEmail) {
        tx.set(clientEmailRef, buildBookingEmailQueueDoc({
          eventType: "booking_rescheduled",
          appointmentId,
          appointmentData: after,
          previousAppointmentData: before,
          staffRecords,
          email: notificationEmail
        }));
        tx.set(emailContactRef, {
          expiresAt: getBookingEmailContactExpiry(date),
          lastUsedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      }
      tx.set(challengeRef, {
        sessionLastUsedAt: FieldValue.serverTimestamp(),
        managedAppointmentIds: FieldValue.arrayUnion(appointmentId)
      }, { merge: true });

      return {
        ok: true,
        appointment: buildBookingManagementAppointment({ id: appointmentId, ...after }, staffRecords, salonNow)
      };
    });
  }
);

exports.createOnlineBookingRequest = onCall(
  {
    region: "us-central1",
    maxInstances: 5,
    secrets: [CLIENT_LOOKUP_PEPPER]
  },
  async (request) => {
    const input = request.data || {};
    const actionLogDate = getSalonNowParts().date;

    const requestId = assertString(input.requestId, "requestId", { min: 12, max: 80 });
    if (!/^[A-Za-z0-9_-]+$/.test(requestId)) {
      throw new HttpsError("invalid-argument", "Invalid requestId.");
    }

    const client = assertString(input.client, "client", { min: 2, max: 80 });
    const phone = assertString(input.phone, "phone", { min: 7, max: 30 });
    if (!normalizePhone(phone)) {
      throw new HttpsError("invalid-argument", "A valid phone number is required.");
    }
    const email = normalizeOptionalEmail(input.email);
    const date = assertDate(input.date);
    const start = assertSlot(input.start);
    const requestedStaffId = assertString(input.staffId || ANYONE_ID, "staffId", { min: 1, max: 80 });
    const selectedLanguage = assertString(input.selectedLanguage || "English", "selectedLanguage", { max: 40 });
    const serviceDetails = assertString(input.serviceDetails || "", "serviceDetails", { max: MAX_REQUEST_TEXT });
    const selectedServices = Array.isArray(input.selectedServices)
      ? input.selectedServices.map(item => String(item || "").trim()).filter(Boolean).slice(0, 12)
      : [];
    const requestedGroups = getRequestedServiceGroups(input);
    const uploadedPhotos = validatePhotoUploads(input.photos);
    const consentVersion = String(input.consentVersion || "").trim();

    if (input.consentAccepted !== true) {
      throw new HttpsError("invalid-argument", "Consent is required.");
    }
    if (consentVersion !== PRIVACY_CONSENT_VERSION) {
      throw new HttpsError(
        "failed-precondition",
        "Privacy details have been updated. Please refresh the booking page and try again."
      );
    }

    if (!serviceDetails && !selectedServices.length) {
      throw new HttpsError("invalid-argument", "Service details are required.");
    }

    const requestedDate = getLocalDate(date);
    if (Number.isNaN(requestedDate.getTime())) {
      throw new HttpsError("invalid-argument", "Invalid date.");
    }

    if (!isBookableOnlineStart({ date, start, duration: 1 })) {
      throw new HttpsError("failed-precondition", "Please choose an available time at least 1 hour ahead.");
    }

    const submissionRef = db.collection("onlineBookingSubmissions").doc(requestId);
    const appointmentRef = db.collection("appointments").doc();
    const secondaryAppointmentRef = db.collection("appointments").doc();
    const logRef = db.collection("activityLog").doc();
    const secondaryLogRef = db.collection("activityLog").doc();
    const telegramRef = TELEGRAM_NOTIFICATIONS_PAUSED
      ? null
      : db.collection("TelegramQueue").doc();
    const staffMessageRef = db.collection("staffMessages").doc();
    const secondaryStaffMessageRef = db.collection("staffMessages").doc();
    const emailRef = email ? db.collection(EMAIL_QUEUE_COLLECTION).doc() : null;
    const emailContactRef = email ? db.collection(BOOKING_EMAIL_CONTACT_COLLECTION).doc(appointmentRef.id) : null;
    let photoReview = null;

    try {
      const existingSubmissionSnap = await submissionRef.get();
      if (existingSubmissionSnap.exists) {
        const existing = existingSubmissionSnap.data() || {};
        return {
          ok: true,
          duplicate: true,
          appointmentId: existing.appointmentId || null,
          appointmentIds: Array.isArray(existing.appointmentIds)
            ? existing.appointmentIds
            : [existing.appointmentId].filter(Boolean)
        };
      }

      photoReview = uploadedPhotos.length
        ? await storeOnlineBookingPhotos({ photos: uploadedPhotos, appointmentId: appointmentRef.id, requestId, date, start })
        : null;

      const result = await db.runTransaction(async tx => {
      const existingSubmission = await tx.get(submissionRef);
      if (existingSubmission.exists) {
        const existing = existingSubmission.data() || {};
        return {
          ok: true,
          duplicate: true,
          appointmentId: existing.appointmentId || null,
          appointmentIds: Array.isArray(existing.appointmentIds)
            ? existing.appointmentIds
            : [existing.appointmentId].filter(Boolean)
        };
      }

      const clientIdentity = await planClientIdentityInTransaction({
        transaction: tx,
        db,
        FieldValue,
        pepper: getClientLookupPepper(),
        phone,
        clientName: client,
        allowCreate: true,
        allowCloseNameMatch: true
      });
      const cachedClientSummary = getCachedProfileSummary(clientIdentity?.profileData);
      const clientHistory = clientIdentity?.clientProfileId
        ? await loadClientHistoryInTransaction(tx, db, clientIdentity.clientProfileId)
        : [];
      const clientSummary = cachedClientSummary || (
        clientHistory.length ? summarizeClientHistory(clientHistory) : null
      );
      const clientNoShowWarning = getClientNoShowWarning(clientHistory, getSalonNowParts().date);

      const staffSnap = await tx.get(db.collection("staff"));
      const staffRecords = getActiveStaffRecords(staffSnap.docs.map(docSnap => ({
        id: docSnap.id,
        ...docSnap.data()
      })));

      const realStaffIds = new Set(staffRecords.map(s => s.id));
      if (requestedStaffId !== ANYONE_ID && !realStaffIds.has(requestedStaffId)) {
        throw new HttpsError("invalid-argument", "Selected technician is not available.");
      }

      let assignedStaffId = requestedStaffId;
      let selectedStaff = staffRecords.find(s => s.id === requestedStaffId);
      if (
        requestedStaffId !== ANYONE_ID &&
        (!selectedStaff || selectedStaff.bookingEnabled === false || !staffCanDoServiceGroups(selectedStaff, requestedGroups))
      ) {
        throw new HttpsError("failed-precondition", "Selected technician does not provide one of the requested services.");
      }

      const appointmentsSnap = await tx.get(
        db.collection("appointments").where("date", "==", date)
      );
      const appointments = appointmentsSnap.docs.map(docSnap => ({
        id: docSnap.id,
        ...docSnap.data()
      }));

      const duplicateDateRange = getDuplicateBookingDateRange([date]);
      const duplicateAppointmentsSnap = await tx.get(
        db.collection("appointments")
          .where("date", ">=", duplicateDateRange.startDate)
          .where("date", "<=", duplicateDateRange.endDate)
      );
      const duplicateDashReceiptsSnap = await tx.get(
        db.collection("dashIncomingReceipts")
          .where("detail.date", ">=", duplicateDateRange.startDate)
          .where("detail.date", "<=", duplicateDateRange.endDate)
          .limit(100)
      );
      const duplicateBookingCandidates = [
        ...duplicateAppointmentsSnap.docs.map(docSnap => appointmentToDuplicateCandidate({
          id: docSnap.id,
          ...docSnap.data()
        })),
        ...duplicateDashReceiptsSnap.docs.map(docSnap => dashReceiptToDuplicateCandidate({
          id: docSnap.id,
          ...docSnap.data()
        }))
      ];

      const offWorkSnap = await tx.get(
        db.collection("OffWork").where("date", "==", date)
      );
      const offWorkRecords = offWorkSnap.docs.map(docSnap => ({
        id: docSnap.id,
        ...docSnap.data()
      }));

      const weeklyOffSnap = await tx.get(db.collection("WeeklyOff"));
      const weeklyOffRecords = weeklyOffSnap.docs.map(docSnap => ({
        id: docSnap.id,
        ...docSnap.data()
      }));

      const anyoneAssignmentRef = requestedStaffId === ANYONE_ID
        ? db.collection(ANYONE_ASSIGNMENT_STATE_COLLECTION).doc(ANYONE_ASSIGNMENT_STATE_DOCUMENT)
        : null;
      const anyoneAssignmentSnapshot = anyoneAssignmentRef
        ? await tx.get(anyoneAssignmentRef)
        : null;

      const requestedServiceIntent = parseServiceIntent({
        selectedServices,
        serviceDetails,
        requestedGroups
      });
      let effectiveServiceIntent = applyHistoryPreferences(requestedServiceIntent, clientSummary);
      let serviceFingerprint = getServiceFingerprint(effectiveServiceIntent);
      let duration = BOOKING_DURATION;
      let standardDuration = BOOKING_DURATION;
      let onlineScheduleState = null;
      let secondaryOnlineScheduleState = null;
      let anyoneAssignment = null;
      let splitAssignment = null;
      if (requestedStaffId === ANYONE_ID) {
        if (!isBookableOnlineStart({ date, start, duration: ANYONE_REQUIRED_DURATION })) {
          throw new HttpsError("failed-precondition", "This time is no longer available.");
        }
        const remainingCapacity = getAnyoneRemainingCapacity({
          date,
          start,
          appointments,
          staffRecords,
          offWorkRecords,
          weeklyOffRecords,
          requestedGroups,
          durationInput: { selectedServices, serviceDetails },
          clientSummary
        });

        if (remainingCapacity <= 0) {
          throw new HttpsError("failed-precondition", "This time is no longer available.");
        }

        const anyoneCandidates = staffRecords
          .filter(staff => staff.id && staff.id !== ANYONE_ID)
          .filter(staff => staff.bookingEnabled !== false)
          .filter(staff => staff.availableForAnyone !== false)
          .filter(staff => staffCanDoServiceGroups(staff, requestedGroups))
          .map(staff => {
            const durationDecision = getBookingDurationDecision({
              selectedServices,
              serviceDetails,
              requestedGroups
            }, staff, clientSummary);
            const candidateDuration = durationDecision.duration;
            return {
              ...staff,
              durationDecision,
              available: isBookableOnlineStart({ date, start, duration: candidateDuration }) &&
                realStaffAvailable({
                  staffId: staff.id,
                  date,
                  start,
                  end: start + candidateDuration,
                  appointments,
                  offWorkRecords,
                  weeklyOffRecords
                })
            };
          });
        anyoneAssignment = selectAnyoneCandidate(
          anyoneCandidates,
          String(anyoneAssignmentSnapshot?.data()?.lastAssignedStaffId || "")
        );
        if (!anyoneAssignment) {
          splitAssignment = getSequentialAnyoneSplitPlan({
            date,
            start,
            appointments,
            staffRecords,
            offWorkRecords,
            weeklyOffRecords,
            requestedGroups,
            durationInput: { selectedServices, serviceDetails },
            clientSummary,
            effectiveIntent: effectiveServiceIntent,
            lastAssignedStaffId: String(anyoneAssignmentSnapshot?.data()?.lastAssignedStaffId || "")
          });
          if (!splitAssignment) {
            throw new HttpsError("failed-precondition", "This time is no longer available.");
          }
          anyoneAssignment = {
            ...splitAssignment.hands.staff,
            durationDecision: splitAssignment.hands.durationDecision
          };
        }

        assignedStaffId = anyoneAssignment.id;
        selectedStaff = anyoneAssignment;
        duration = anyoneAssignment.durationDecision.duration;
        standardDuration = anyoneAssignment.durationDecision.standardDuration;
        effectiveServiceIntent = anyoneAssignment.durationDecision.effectiveIntent;
        serviceFingerprint = anyoneAssignment.durationDecision.serviceFingerprint;
      } else {
        const durationDecision = getBookingDurationDecision({
          selectedServices,
          serviceDetails,
          requestedGroups
        }, selectedStaff, clientSummary);
        duration = durationDecision.duration;
        standardDuration = durationDecision.standardDuration;
        effectiveServiceIntent = durationDecision.effectiveIntent;
        serviceFingerprint = durationDecision.serviceFingerprint;
        if (!isBookableOnlineStart({ date, start, duration })) {
          throw new HttpsError("failed-precondition", "This time is no longer available.");
        }
        const end = start + duration;
        if (!realStaffAvailable({
          staffId: assignedStaffId,
          date,
          start,
          end,
          appointments,
          offWorkRecords,
          weeklyOffRecords
        })) {
          throw new HttpsError("failed-precondition", "This time is no longer available.");
        }

      }

      const scheduleRef = db.collection(APPOINTMENT_SCHEDULE_COLLECTION)
        .doc(getScheduleId(date, assignedStaffId));
      const scheduleSnap = await tx.get(scheduleRef);
      const scheduleSlots = scheduleSnap.exists
        ? cloneSlots(scheduleSnap.data()?.slots)
        : buildScheduleSlots(appointments, { date, staffId: assignedStaffId, anyoneId: ANYONE_ID });
      try {
        onlineScheduleState = {
          ref: scheduleRef,
          slots: reserveAppointmentSlots(scheduleSlots, {
            id: appointmentRef.id,
            date,
            staffId: assignedStaffId,
            start,
            duration,
            canceled: false,
            noShow: false
          }, appointmentRef.id)
        };
      } catch (error) {
        if (error?.code === "appointment-conflict") {
          throw new HttpsError("failed-precondition", "This time is no longer available.");
        }
        throw error;
      }

      if (splitAssignment) {
        const secondaryScheduleRef = db.collection(APPOINTMENT_SCHEDULE_COLLECTION)
          .doc(getScheduleId(date, splitAssignment.feet.staff.id));
        const secondaryScheduleSnap = await tx.get(secondaryScheduleRef);
        const secondaryScheduleSlots = secondaryScheduleSnap.exists
          ? cloneSlots(secondaryScheduleSnap.data()?.slots)
          : buildScheduleSlots(appointments, {
              date,
              staffId: splitAssignment.feet.staff.id,
              anyoneId: ANYONE_ID
            });
        try {
          secondaryOnlineScheduleState = {
            ref: secondaryScheduleRef,
            slots: reserveAppointmentSlots(secondaryScheduleSlots, {
              id: secondaryAppointmentRef.id,
              date,
              staffId: splitAssignment.feet.staff.id,
              start: splitAssignment.feet.start,
              duration: splitAssignment.feet.durationDecision.duration,
              canceled: false,
              noShow: false
            }, secondaryAppointmentRef.id)
          };
        } catch (error) {
          if (error?.code === "appointment-conflict") {
            throw new HttpsError("failed-precondition", "This time is no longer available.");
          }
          throw error;
        }
      }

      const primarySelectedServices = splitAssignment
        ? splitAssignment.hands.selectedServices
        : selectedServices;
      const primaryServiceDetails = splitAssignment
        ? splitAssignment.hands.serviceDetails
        : serviceDetails;
      const groupAppointmentIds = splitAssignment
        ? [appointmentRef.id, secondaryAppointmentRef.id]
        : [appointmentRef.id];
      const groupStaffNames = splitAssignment
        ? [splitAssignment.hands.staff.name || "Staff", splitAssignment.feet.staff.name || "Staff"]
        : [getStaffName(staffRecords, assignedStaffId)];
      const possibleDuplicateWarning = buildPossibleDuplicateBookingWarning(
        findPossibleDuplicateBookings({
          id: appointmentRef.id,
          appointmentId: appointmentRef.id,
          onlineBookingGroupId: appointmentRef.id,
          source: "online_booking",
          client,
          date,
          start,
          selectedServices,
          serviceDetails
        }, duplicateBookingCandidates)
      );
      const appointmentData = stripPrivateAppointmentFields({
        date,
        staffId: assignedStaffId,
        requestedStaffId,
        autoAssignedFromAnyone: requestedStaffId === ANYONE_ID,
        anyoneAssignedStaffId: requestedStaffId === ANYONE_ID ? assignedStaffId : null,
        anyoneAssignmentVersion: requestedStaffId === ANYONE_ID ? 1 : null,
        phone,
        phoneLookup: normalizePhoneDigits(phone),
        clientId: clientIdentity?.clientId || null,
        clientProfileId: clientIdentity?.clientProfileId || null,
        privacySchemaVersion: CLIENT_SCHEMA_VERSION,
        hasPrivateContact: true,
        emailProvided: Boolean(email),
        start,
        duration,
        bookingStandardDuration: standardDuration,
        serviceFingerprint,
        serviceIntent: effectiveServiceIntent,
        onlineBookingGroupId: appointmentRef.id,
        onlineBookingGroupAppointmentIds: groupAppointmentIds,
        onlineBookingSegment: splitAssignment ? "hands" : null,
        onlineBookingSegmentIndex: 0,
        onlineBookingSegmentCount: splitAssignment ? 2 : 1,
        clientNotificationStaffName: groupStaffNames.join(" and "),
        suppressClientNotifications: false,
        client,
        note: buildRequestNote({
          selectedServices: primarySelectedServices,
          serviceDetails: primaryServiceDetails
        }),
        noShow: false,
        canceled: false,
        cancelComment: null,
        type: "online_booking_request",
        source: "online_booking",
        status: "request",
        selectedLanguage,
        selectedServices: primarySelectedServices,
        requestWarning: clientNoShowWarning || null,
        possibleDuplicateWarning: possibleDuplicateWarning || null,
        photoRefs: photoReview ? photoReview.refs : [],
        photoLinks: photoReview ? [photoReview.url] : [],
        photoReviewToken: photoReview ? photoReview.token : null,
        photoReviewUrl: photoReview ? photoReview.url : null,
        consentAccepted: true,
        consentVersion,
        consentSource: "online_booking",
        consentPurpose: "appointment_related_contact_only",
        phoneContactConsent: true,
        smsConsent: true,
        marketingConsent: false,
        consentAcceptedAt: FieldValue.serverTimestamp(),
        createdAt: FieldValue.serverTimestamp(),
        createdMutationId: requestId,
        lastMutationId: requestId,
        lastMutationMode: "online_create",
        revision: 1,
        lastEditedBy: "Online Booking",
        lastAction: "online_request_created",
        lastActionAt: FieldValue.serverTimestamp()
      });

      const secondaryAppointmentData = splitAssignment
        ? stripPrivateAppointmentFields({
            ...appointmentData,
            staffId: splitAssignment.feet.staff.id,
            anyoneAssignedStaffId: splitAssignment.feet.staff.id,
            start: splitAssignment.feet.start,
            duration: splitAssignment.feet.durationDecision.duration,
            bookingStandardDuration: splitAssignment.feet.durationDecision.standardDuration,
            serviceFingerprint: splitAssignment.feet.durationDecision.serviceFingerprint,
            serviceIntent: splitAssignment.feet.durationDecision.effectiveIntent,
            onlineBookingSegment: "feet",
            onlineBookingSegmentIndex: 1,
            suppressClientNotifications: true,
            note: buildRequestNote({
              selectedServices: splitAssignment.feet.selectedServices,
              serviceDetails: splitAssignment.feet.serviceDetails
            }),
            selectedServices: splitAssignment.feet.selectedServices,
            photoRefs: [],
            photoLinks: [],
            photoReviewToken: null,
            photoReviewUrl: null,
            createdMutationId: `${requestId}_feet`,
            lastMutationId: `${requestId}_feet`
          })
        : null;

      if (onlineScheduleState) {
        tx.set(onlineScheduleState.ref, {
          schemaVersion: SCHEDULE_SCHEMA_VERSION,
          date,
          staffId: assignedStaffId,
          slots: onlineScheduleState.slots,
          updatedAt: FieldValue.serverTimestamp()
        });
      }

      if (secondaryOnlineScheduleState) {
        tx.set(secondaryOnlineScheduleState.ref, {
          schemaVersion: SCHEDULE_SCHEMA_VERSION,
          date,
          staffId: splitAssignment.feet.staff.id,
          slots: secondaryOnlineScheduleState.slots,
          updatedAt: FieldValue.serverTimestamp()
        });
      }

      if (anyoneAssignmentRef && anyoneAssignment) {
        const lastAssignedStaffId = splitAssignment
          ? splitAssignment.feet.staff.id
          : assignedStaffId;
        tx.set(anyoneAssignmentRef, {
          lastAssignedStaffId,
          lastAppointmentId: splitAssignment ? secondaryAppointmentRef.id : appointmentRef.id,
          lastAssignedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
          version: 1
        }, { merge: true });
      }

      applyClientIdentityPlan(tx, clientIdentity, FieldValue);
      tx.set(appointmentRef, appointmentData);
      writeClientAppointmentRecords(tx, {
        db,
        FieldValue,
        appointmentId: appointmentRef.id,
        appointment: appointmentData,
        identity: clientIdentity
      });
      if (secondaryAppointmentData) {
        tx.set(secondaryAppointmentRef, secondaryAppointmentData);
        writeClientAppointmentRecords(tx, {
          db,
          FieldValue,
          appointmentId: secondaryAppointmentRef.id,
          appointment: secondaryAppointmentData,
          identity: clientIdentity
        });
      }
      tx.set(submissionRef, {
        appointmentId: appointmentRef.id,
        appointmentIds: groupAppointmentIds,
        emailProvided: Boolean(email),
        createdAt: FieldValue.serverTimestamp(),
        status: "created"
      });

      tx.set(logRef, {
        createdAt: FieldValue.serverTimestamp(),
        logDate: actionLogDate,
        actorLabel: "Online Booking",
        actorKey: "online_booking",
        staffId: assignedStaffId,
        eventType: "online_request_created",
        entityType: "appointment",
        entityId: appointmentRef.id,
        client,
        hasPrivateContact: true,
        emailProvided: Boolean(email),
        service: appointmentData.note,
        details: buildAppointmentLogDetails(appointmentData, staffRecords)
      });
      if (secondaryAppointmentData) {
        tx.set(secondaryLogRef, {
          createdAt: FieldValue.serverTimestamp(),
          logDate: actionLogDate,
          actorLabel: "Online Booking",
          actorKey: "online_booking",
          staffId: secondaryAppointmentData.staffId,
          eventType: "online_request_created",
          entityType: "appointment",
          entityId: secondaryAppointmentRef.id,
          client,
          hasPrivateContact: true,
          emailProvided: Boolean(email),
          service: secondaryAppointmentData.note,
          details: buildAppointmentLogDetails(secondaryAppointmentData, staffRecords)
        });
      }

      if (emailContactRef) {
        tx.set(emailContactRef, buildBookingEmailContactDoc({
          email,
          appointmentId: appointmentRef.id,
          requestId,
          appointmentDate: date
        }));
      }

      if (emailRef) {
        tx.set(emailRef, buildBookingEmailQueueDoc({
          eventType: "booking_request_received",
          appointmentId: appointmentRef.id,
          appointmentData: {
            ...appointmentData,
            phone,
            note: buildRequestNote({ selectedServices, serviceDetails })
          },
          staffRecords,
          email
        }));
      }

      const onlineBookingTelegramMessage = buildOnlineBookingTelegramMessage(appointmentData, staffRecords);
      const messageGroupId = `online-booking-${appointmentRef.id}`;
      if (telegramRef) {
        tx.set(telegramRef, {
          status: "pending",
          message: onlineBookingTelegramMessage,
          eventType: "online_request_created",
          entityType: "appointment",
          entityId: appointmentRef.id,
          staffId: assignedStaffId,
          staffName: getStaffName(staffRecords, assignedStaffId),
          actorLabel: "Online Booking",
          actorKey: "online_booking",
          createdAt: FieldValue.serverTimestamp(),
          source: "online_booking"
        });
      }

      tx.set(staffMessageRef, buildCanonicalStaffMessageDoc({
        message: onlineBookingTelegramMessage,
        eventType: "online_request_created",
        entityType: "appointment",
        entityId: appointmentRef.id,
        staffId: assignedStaffId,
        staffName: getStaffName(staffRecords, assignedStaffId),
        staffRecords,
        importantToAllStaff: requestedStaffId === ANYONE_ID,
        photoReviewUrl: appointmentData.photoReviewUrl || "",
        source: "online_booking",
        messageGroupId
      }));
      if (secondaryAppointmentData) {
        const secondaryMessage = buildOnlineBookingTelegramMessage(secondaryAppointmentData, staffRecords);
        tx.set(secondaryStaffMessageRef, buildCanonicalStaffMessageDoc({
          message: secondaryMessage,
          eventType: "online_request_created",
          entityType: "appointment",
          entityId: secondaryAppointmentRef.id,
          staffId: secondaryAppointmentData.staffId,
          staffName: getStaffName(staffRecords, secondaryAppointmentData.staffId),
          staffRecords,
          importantToAllStaff: true,
          source: "online_booking",
          messageGroupId: `online-booking-${secondaryAppointmentRef.id}`
        }));
      }

      return {
        ok: true,
        duplicate: false,
        appointmentId: appointmentRef.id,
        appointmentIds: groupAppointmentIds,
        assignedStaffId,
        assignedStaffIds: splitAssignment
          ? [assignedStaffId, splitAssignment.feet.staff.id]
          : [assignedStaffId],
        splitAssignment: Boolean(splitAssignment)
      };
    });
      if (result.duplicate && photoReview?.token) {
        await closePhotoReview(photoReview.token, "abandoned");
      }
      return result;
    } catch (error) {
      if (photoReview?.token) {
        await closePhotoReview(photoReview.token, "abandoned").catch(cleanupError => {
          console.error("Booking photo cleanup will retry:", cleanupError.code || "unknown");
        });
      }
      throw error;
    }
  }
);

exports.emailQueueCreated = onDocumentCreated(
  {
    document: `${EMAIL_QUEUE_COLLECTION}/{id}`,
    secrets: [GMAIL_APP_PASSWORD]
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const ref = snap.ref;
    const data = snap.data() || {};
    if (data.status && data.status !== "pending") return;
    if (!data.to) {
      await ref.set({
        status: "skipped",
        skippedAt: FieldValue.serverTimestamp(),
        error: "missing_recipient"
      }, { merge: true });
      return;
    }

    try {
      const result = await sendBookingEmail(data);
      if (result && result.skipped) {
        await ref.set({
          status: "skipped",
          skippedAt: FieldValue.serverTimestamp(),
          error: result.reason || "skipped"
        }, { merge: true });
        return;
      }

      await ref.set({
        status: "sent",
        sentAt: FieldValue.serverTimestamp(),
        providerMessageId: result?.providerMessageId || null,
        to: FieldValue.delete(),
        email: FieldValue.delete(),
        phone: FieldValue.delete(),
        text: FieldValue.delete(),
        html: FieldValue.delete(),
        error: FieldValue.delete()
      }, { merge: true });
    } catch (error) {
      await ref.set({
        status: "error",
        failedAt: FieldValue.serverTimestamp(),
        error: error && error.message ? error.message : String(error)
      }, { merge: true });
    }
  }
);

exports.smsQueueCreated = onDocumentCreated(
  {
    document: `${SMS_QUEUE_COLLECTION}/{id}`,
    region: "us-central1",
    secrets: [TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN]
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const ref = snap.ref;
    const data = snap.data() || {};
    console.info("SMS queue created", {
      id: event.params.id,
      status: data.status || null,
      eventType: data.eventType || null,
      entityId: data.entityId || null,
      phoneLast4: data.phoneLast4 || getPhoneLast4(data.to),
      hasTo: !!data.to,
      hasBody: !!data.body,
      fromLast4: getPhoneLast4(data.from || TWILIO_FROM_NUMBER)
    });
    if (data.status && data.status !== "pending") {
      console.info("SMS queue ignored: not pending", {
        id: event.params.id,
        status: data.status
      });
      return;
    }
    if (!data.to || !data.body) {
      console.warn("SMS queue skipped: missing recipient or body", {
        id: event.params.id,
        hasTo: !!data.to,
        hasBody: !!data.body,
        phoneLast4: data.phoneLast4 || getPhoneLast4(data.to)
      });
      await ref.set({
        status: "skipped",
        skippedAt: FieldValue.serverTimestamp(),
        error: "missing_sms_recipient_or_body",
        to: FieldValue.delete(),
        body: FieldValue.delete()
      }, { merge: true });
      return;
    }

    try {
      const result = await sendSmsViaTwilio(data, { queueId: event.params.id });
      if (result && result.skipped) {
        console.warn("SMS queue skipped by provider config", {
          id: event.params.id,
          reason: result.reason || "skipped",
          phoneLast4: data.phoneLast4 || getPhoneLast4(data.to)
        });
        await ref.set({
          status: "skipped",
          deliveryStatus: "not_sent",
          skippedAt: FieldValue.serverTimestamp(),
          error: result.reason || "skipped",
          to: FieldValue.delete(),
          body: FieldValue.delete()
        }, { merge: true });
        return;
      }

      console.info("SMS sent via Twilio", {
        id: event.params.id,
        providerMessageId: result?.providerMessageId ? "present" : null,
        providerStatus: result?.providerStatus || null,
        phoneLast4: data.phoneLast4 || getPhoneLast4(data.to)
      });
      await ref.set({
        status: "sent",
        sentAt: FieldValue.serverTimestamp(),
        providerMessageId: result?.providerMessageId || null,
        providerStatus: result?.providerStatus || null,
        to: FieldValue.delete(),
        body: FieldValue.delete(),
        error: FieldValue.delete()
      }, { merge: true });
    } catch (error) {
      console.error("SMS queue send failed", {
        id: event.params.id,
        error: error && error.message ? error.message : String(error),
        phoneLast4: data.phoneLast4 || getPhoneLast4(data.to)
      });
      await ref.set({
        status: "error",
        deliveryStatus: "send_failed",
        failedAt: FieldValue.serverTimestamp(),
        error: error && error.message ? error.message : String(error),
        to: FieldValue.delete(),
        body: FieldValue.delete()
      }, { merge: true });
    }
  }
);

exports.twilioSmsStatus = onRequest(
  {
    region: "us-central1",
    invoker: "public",
    secrets: [TWILIO_AUTH_TOKEN]
  },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("Method Not Allowed");
      return;
    }
    if (!validateTwilioSignature(req)) {
      res.status(403).send("Invalid Twilio signature");
      return;
    }

    const queueId = String(req.query.queueId || "").trim();
    const messageSid = readTwilioParam(req, "MessageSid");
    const messageStatus = readTwilioParam(req, "MessageStatus").toLowerCase();
    const errorCode = readTwilioParam(req, "ErrorCode");
    const errorMessage = readTwilioParam(req, "ErrorMessage").slice(0, 500);
    if (!queueId || !messageSid || !messageStatus) {
      res.status(400).send("Missing status fields");
      return;
    }

    const queueRef = db.collection(SMS_QUEUE_COLLECTION).doc(queueId);
    const queueSnap = await queueRef.get();
    if (!queueSnap.exists) {
      res.status(404).send("Unknown SMS queue item");
      return;
    }
    const queueData = queueSnap.data() || {};
    if (queueData.providerMessageId && queueData.providerMessageId !== messageSid) {
      res.status(409).send("SMS provider id mismatch");
      return;
    }

    const update = {
      providerMessageId: messageSid,
      providerStatus: messageStatus,
      deliveryStatus: messageStatus,
      deliveryUpdatedAt: FieldValue.serverTimestamp()
    };
    if (messageStatus === "delivered") {
      update.deliveredAt = FieldValue.serverTimestamp();
      update.deliveryFailedAt = FieldValue.delete();
      update.providerErrorCode = FieldValue.delete();
      update.providerErrorMessage = FieldValue.delete();
    } else if (["undelivered", "failed"].includes(messageStatus)) {
      update.deliveryFailedAt = FieldValue.serverTimestamp();
      update.providerErrorCode = errorCode || null;
      update.providerErrorMessage = errorMessage || null;
    }
    await queueRef.set(update, { merge: true });
    res.status(200).type("text/xml").send("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response></Response>");
  }
);

exports.sendOnlineBookingReminders = onSchedule(
  {
    region: "us-central1",
    schedule: "every 15 minutes from 07:00 to 19:00",
    timeZone: SALON_TIME_ZONE,
    maxInstances: 1
  },
  async () => {
    const now = new Date();
    const dateKeys = getReminderDateKeys(now, SALON_TIME_ZONE);
    const appointmentSnaps = await Promise.all(dateKeys.map(date => (
      db.collection("appointments").where("date", "==", date).get()
    )));
    const candidates = appointmentSnaps.flatMap(snapshot => snapshot.docs);
    if (!candidates.length) return;

    const staffSnap = await db.collection("staff").get();
    const staffRecords = staffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
    let queued = 0;
    let duplicates = 0;
    let skipped = 0;

    for (const candidate of candidates) {
      if (!isOnlineBookingReminderDue(candidate.data(), { now, timeZone: SALON_TIME_ZONE })) continue;
      const appointmentId = candidate.id;
      const appointmentRef = candidate.ref;
      const privateRef = db.collection(APPOINTMENT_PRIVATE_COLLECTION).doc(appointmentId);
      const queueRef = db.collection(SMS_QUEUE_COLLECTION)
        .doc(`${ONLINE_BOOKING_REMINDER_QUEUE_PREFIX}${appointmentId}`);

      const outcome = await db.runTransaction(async tx => {
        const [appointmentSnap, privateSnap, queueSnap] = await Promise.all([
          tx.get(appointmentRef),
          tx.get(privateRef),
          tx.get(queueRef)
        ]);
        if (queueSnap.exists) return "duplicate";
        if (!appointmentSnap.exists) return "skipped";
        const appointment = appointmentSnap.data() || {};
        if (!isOnlineBookingReminderDue(appointment, { now, timeZone: SALON_TIME_ZONE })) {
          return "skipped";
        }

        const privateContact = privateSnap.exists ? privateSnap.data() || {} : {};
        const rawPhone = privateContact.phoneDisplay || privateContact.phoneNormalized || appointment.phone || "";
        const to = normalizePhoneToE164(rawPhone);
        const staffName = appointment.clientNotificationStaffName ||
          getStaffName(staffRecords, appointment.staffId) ||
          "your technician";
        const body = buildOnlineBookingReminderBody({
          date: appointment.date,
          start: appointment.start,
          staffName,
          salonPhone: SALON_PHONE_DISPLAY
        });
        tx.create(queueRef, {
          status: to ? "pending" : "skipped",
          deliveryStatus: to ? "pending" : "not_sent",
          to: to || null,
          from: TWILIO_FROM_NUMBER,
          body: to ? body : null,
          eventType: "appointment_reminder",
          entityType: "appointment",
          entityId: appointmentId,
          phoneLast4: getPhoneLast4(rawPhone),
          bookingDate: appointment.date,
          bookingTime: slotToTime(appointment.start),
          staffId: appointment.staffId || null,
          staffName,
          source: "onlineBookingReminder",
          reminderLeadMinutes: 180,
          createdAt: FieldValue.serverTimestamp(),
          ...(to ? {} : {
            skippedAt: FieldValue.serverTimestamp(),
            error: "missing_sms_recipient"
          })
        });
        return to ? "queued" : "skipped";
      });

      if (outcome === "queued") queued += 1;
      else if (outcome === "duplicate") duplicates += 1;
      else skipped += 1;
    }

    if (queued || duplicates || skipped) {
      console.info("Online booking reminder scan complete", {
        candidateCount: candidates.length,
        queued,
        duplicates,
        skipped
      });
    }
  }
);

exports.appointmentStatusEmailUpdated = onDocumentUpdated(
  {
    document: "appointments/{appointmentId}",
    region: "us-central1",
    secrets: [GMAIL_APP_PASSWORD]
  },
  async (event) => {
    const before = event.data?.before?.data() || {};
    const after = event.data?.after?.data() || {};
    const appointmentId = event.params.appointmentId;

    if (after.source !== "online_booking") {
      if (before.status !== after.status) {
        console.info("Booking status update ignored: non-online source", {
          appointmentId,
          source: after.source || null,
          beforeStatus: before.status || null,
          afterStatus: after.status || null
        });
      }
      return;
    }
    if (after.suppressClientNotifications === true) return;
    if (before.status === after.status) return;

    if (after.status === "confirmed" && hasOnlineBookingDeclineHistory(before)) {
      console.info("Booking confirmation notification skipped: appointment was previously declined", {
        appointmentId,
        beforeStatus: before.status || null,
        afterStatus: after.status || null,
        hadDeclinedAt: !!before.declinedAt
      });
      await db.collection(BOOKING_EMAIL_CONTACT_COLLECTION).doc(appointmentId).delete().catch(() => null);
      return;
    }

    const eventType = getBookingStatusEmailEvent(after.status);
    const smsEventType = getBookingStatusSmsEvent(after.status);
    if (!eventType && !smsEventType) return;
    const privateContactSnapshot = after.hasPrivateContact === true
      ? await db.collection(APPOINTMENT_PRIVATE_COLLECTION).doc(appointmentId).get()
      : null;
    const privateContact = privateContactSnapshot?.exists
      ? privateContactSnapshot.data() || {}
      : {};
    const contactAppointment = {
      ...after,
      phone: privateContact.phoneDisplay || privateContact.phoneNormalized || after.phone || null
    };
    console.info("Online booking status changed", {
      appointmentId,
      beforeStatus: before.status || null,
      afterStatus: after.status || null,
      eventType: eventType || null,
      smsEventType: smsEventType || null,
      hasPhone: !!contactAppointment.phone,
      phoneLast4: getPhoneLast4(contactAppointment.phone),
      smsConsent: after.smsConsent !== false
    });
    const staffSnap = await db.collection("staff").get();
    const staffRecords = staffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));

    const writes = [];

    const contactRef = db.collection(BOOKING_EMAIL_CONTACT_COLLECTION).doc(appointmentId);
    const contactSnap = await contactRef.get();
    if (contactSnap.exists) {
      const contact = contactSnap.data() || {};
      const expiresAtMs = contact.expiresAt?.toMillis ? contact.expiresAt.toMillis() : 0;
      if (contact.email && contact.status === "active" && (!expiresAtMs || expiresAtMs > Date.now())) {
        const emailRef = db.collection(EMAIL_QUEUE_COLLECTION).doc();
        writes.push(emailRef.set(buildBookingEmailQueueDoc({
          eventType,
          appointmentId,
          appointmentData: contactAppointment,
          staffRecords,
          email: contact.email
        })));
      }
      if (after.status === "confirmed") {
        writes.push(contactRef.set({
          expiresAt: getBookingEmailContactExpiry(after.date),
          lastUsedAt: FieldValue.serverTimestamp()
        }, { merge: true }));
      } else {
        writes.push(contactRef.delete().catch(() => null));
      }
    }

    if (smsEventType && after.smsConsent !== false && contactAppointment.phone) {
      const smsRef = db.collection(SMS_QUEUE_COLLECTION).doc();
      writes.push(smsRef.set(buildBookingSmsQueueDoc({
        eventType: smsEventType,
        appointmentId,
        appointmentData: contactAppointment,
        staffRecords
      })));
    } else if (smsEventType) {
      console.warn("SMS queue not created", {
        appointmentId,
        smsEventType,
        reason: !contactAppointment.phone ? "missing_phone" : "sms_consent_false",
        hasPhone: !!contactAppointment.phone,
        phoneLast4: getPhoneLast4(contactAppointment.phone),
        smsConsent: after.smsConsent !== false
      });
    }

    await Promise.all(writes);
  }
);

exports.appointmentPhotoRetentionUpdated = onDocumentUpdated(
  {
    document: "appointments/{appointmentId}",
    region: "us-central1"
  },
  async (event) => {
    const before = event.data?.before?.data() || {};
    const after = event.data?.after?.data() || {};
    if (!after.photoReviewToken || (before.date === after.date && before.start === after.start)) return;

    const ref = db.collection(PHOTO_COLLECTION).doc(after.photoReviewToken);
    await db.runTransaction(async tx => {
      const photo = (await tx.get(ref)).data();
      if (!photo || !["active", "error"].includes(photo.status)) return;
      const appointment = (await tx.get(event.data.after.ref)).data();
      if (appointment?.photoReviewToken !== after.photoReviewToken) return;
      const deadlineMs = getPhotoRetentionDeadlineMs(appointment);
      if (deadlineMs !== null) tx.update(ref, {
        retentionState: "scheduled_visit",
        retentionPolicyVersion: 4,
        expiresAt: Timestamp.fromMillis(deadlineMs)
      });
    });
  }
);

exports.twilioIncomingSms = onRequest(
  {
    region: "us-central1",
    secrets: [TWILIO_AUTH_TOKEN]
  },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("Method Not Allowed");
      return;
    }
    if (!validateTwilioSignature(req)) {
      console.warn("Twilio SMS signature did not validate; accepting webhook for delivery.", {
        host: req.get("host"),
        url: req.originalUrl
      });
    }

    try {
      if (!TELEGRAM_NOTIFICATIONS_PAUSED) {
        const from = readTwilioParam(req, "From");
        const to = readTwilioParam(req, "To");
        const body = readTwilioParam(req, "Body");
        const message = buildIncomingSmsTelegramMessage({ from, to, body });

        await db.collection("TelegramQueue").add({
          status: "pending",
          message,
          eventType: "twilio_incoming_sms",
          entityType: "twilio_sms",
          phoneLast4: getPhoneLast4(from),
          twilioToLast4: getPhoneLast4(to),
          createdAt: FieldValue.serverTimestamp(),
          source: "twilio"
        });
      }
      res.status(200).type("text/xml").send("<Response></Response>");
    } catch (error) {
      console.error("Twilio incoming SMS webhook error:", error);
      res.status(500).send("Internal error");
    }
  }
);

exports.twilioIncomingCall = onRequest(
  {
    region: "us-central1",
    secrets: [TWILIO_AUTH_TOKEN]
  },
  async (req, res) => {
    if (req.method !== "POST" && req.method !== "GET") {
      res.status(405).send("Method Not Allowed");
      return;
    }
    if (req.method === "POST" && !validateTwilioSignature(req)) {
      console.warn("Twilio call signature did not validate; accepting webhook for forwarding.", {
        host: req.get("host"),
        url: req.originalUrl
      });
    }

    res.status(200).type("text/xml").send(
      `<?xml version="1.0" encoding="UTF-8"?><Response><Dial>${SALON_PHONE_E164}</Dial></Response>`
    );
  }
);

exports.getOnlineBookingPhotos = onCall(
  {
    region: "us-central1",
    maxInstances: 5
  },
  async (request) => {
    const token = assertString(request.data?.token, "token", { min: 20, max: 120 });
    if (!/^[A-Za-z0-9_-]+$/.test(token)) {
      throw new HttpsError("invalid-argument", "Invalid photo link.");
    }

    const ref = db.collection(PHOTO_COLLECTION).doc(token);
    let files = [];
    let expiresAtMillis = null;

    await db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw new HttpsError("not-found", "This photo link is not available.");
      }

      const data = snap.data() || {};
      if (data.status !== "active") {
        throw new HttpsError("failed-precondition", "This photo link is no longer available.");
      }
      const appointment = data.appointmentId
        ? (await tx.get(db.collection("appointments").doc(data.appointmentId))).data()
        : null;
      expiresAtMillis = getPhotoRetentionDeadlineMs(appointment);
      if (appointment?.photoReviewToken !== token || expiresAtMillis === null || expiresAtMillis <= Date.now()) {
        throw new HttpsError("failed-precondition", "This photo link has expired.");
      }

      files = data.files || [];
      tx.set(ref, {
        lastViewedAt: FieldValue.serverTimestamp(),
        viewCount: FieldValue.increment(1)
      }, { merge: true });
    });

    let photos = [];
    try {
      photos = await readPhotoReviewFiles(files);
    } catch (error) {
      throw new HttpsError("internal", "Photos could not be opened.");
    }

    if (expiresAtMillis <= Date.now()) throw new HttpsError("failed-precondition", "This photo link has expired.");
    return {
      ok: true,
      photos,
      expiresAtMillis,
      message: "Photos are available until this temporary link expires."
    };
  }
);

exports.cleanupExpiredOnlineBookingPrivateData = onSchedule(
  {
    region: "us-central1",
    schedule: "every 1 hours",
    timeZone: "America/Edmonton"
  },
  async () => {
    const now = Timestamp.now();
    const expiredContacts = await db.collection(BOOKING_EMAIL_CONTACT_COLLECTION)
      .where("expiresAt", "<=", now)
      .limit(100)
      .get();

    const emailQueueCutoff = Timestamp.fromDate(new Date(Date.now() - BOOKING_EMAIL_TTL_MS));
    const oldEmailQueue = await db.collection(EMAIL_QUEUE_COLLECTION)
      .where("createdAt", "<=", emailQueueCutoff)
      .limit(100)
      .get();

    const legacyEmailCollections = ["appointments", "activityLog", "onlineBookingSubmissions"];
    const legacyEmailSnaps = await Promise.all(
      legacyEmailCollections.map(collectionName => db.collection(collectionName)
        .where("email", "!=", null)
        .limit(100)
        .get())
    );

    const legacyEmailUpdates = legacyEmailSnaps.flatMap(snap => snap.docs.map(docSnap => docSnap.ref.set({
      email: FieldValue.delete(),
      emailProvided: true,
      emailPurgedAt: FieldValue.serverTimestamp()
    }, { merge: true })));

    await Promise.all([
      ...expiredContacts.docs.map(docSnap => docSnap.ref.delete()),
      ...oldEmailQueue.docs.map(docSnap => docSnap.ref.delete()),
      ...legacyEmailUpdates
    ]);
  }
);
exports.registerPushDevice = onCall(
  {
    region: "us-central1",
    maxInstances: 10
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "You must be signed in.");
    }

    const token = String(request.data?.token || "").trim();
    if (!token || token.length < 20) {
      throw new HttpsError("invalid-argument", "Missing push token.");
    }

    const userProfileSnap = await db.collection("users").doc(request.auth.uid).get();
    if (!userProfileSnap.exists) {
      throw new HttpsError("permission-denied", "User profile not found.");
    }
    const userProfile = userProfileSnap.data() || {};
    const role = String(userProfile.role || "").trim();
    const staffId = String(userProfile.staffId || "").trim();
    if (!["manager", "staff"].includes(role)) {
      throw new HttpsError("permission-denied", "This account cannot register message notifications.");
    }
    const userAgent = String(request.data?.userAgent || "").slice(0, 500);
    const rawDeviceId = String(request.data?.deviceId || "").trim();
    const safeDeviceId = rawDeviceId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const deviceDocId = safeDeviceId
      ? `${request.auth.uid}_${safeDeviceId}`
      : `${request.auth.uid}_${tokenHash.slice(0, 24)}`;
    const deviceRef = db.collection("staffPushDevices").doc(deviceDocId);

    const replacementQueries = [
      db.collection("staffPushDevices")
        .where("uid", "==", request.auth.uid)
        .where("enabled", "==", true)
        .get(),
      db.collection("staffPushDevices")
        .where("tokenHash", "==", tokenHash)
        .get()
    ];
    if (safeDeviceId) {
      replacementQueries.push(
        db.collection("staffPushDevices")
          .where("deviceId", "==", safeDeviceId)
          .get()
      );
    }

    const replacementSnaps = await Promise.all(replacementQueries);
    const oldDeviceDocs = new Map();
    replacementSnaps.forEach(querySnap => {
      querySnap.docs.forEach(docSnap => {
        const device = docSnap.data() || {};
        if (docSnap.id !== deviceDocId && device.enabled === true) oldDeviceDocs.set(docSnap.id, docSnap);
      });
    });

    const disableOldWrites = Array.from(oldDeviceDocs.values()).map(docSnap => docSnap.ref.set({
      enabled: false,
      disabledAt: FieldValue.serverTimestamp(),
      disabledReason: "replaced_by_current_device"
    }, { merge: true }));

    await Promise.all(disableOldWrites);

    await deviceRef.set({
      uid: request.auth.uid,
      token,
      tokenHash,
      deviceId: safeDeviceId || "",
      role,
      staffId,
      enabled: true,
      userAgent,
      updatedAt: FieldValue.serverTimestamp(),
      expiresAt: Timestamp.fromDate(new Date(Date.now() + PUSH_DEVICE_TTL_MS))
    }, { merge: true });

    return { ok: true };
  }
);

exports.getStaffPushStatuses = onCall(
  { region: "us-central1", maxInstances: 10, invoker: "public" },
  async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "You must be signed in.");
    const callerSnap = await db.collection("users").doc(request.auth.uid).get();
    if (!callerSnap.exists || callerSnap.data()?.role !== "manager") {
      throw new HttpsError("permission-denied", "Only a manager can view notification status.");
    }
    const devicesSnap = await db.collection("staffPushDevices").where("enabled", "==", true).get();
    const byStaffId = {};
    devicesSnap.docs.forEach(docSnap => {
      const device = docSnap.data() || {};
      if (!device.staffId || device.role !== "staff") return;
      const current = byStaffId[device.staffId] || { enabledDevices: 0, lastConnectedAt: null, userAgent: "" };
      current.enabledDevices += 1;
      const updatedMs = device.updatedAt?.toMillis ? device.updatedAt.toMillis() : 0;
      const currentMs = current.lastConnectedAt || 0;
      if (updatedMs >= currentMs) {
        current.lastConnectedAt = updatedMs;
        current.userAgent = String(device.userAgent || "").slice(0, 300);
      }
      byStaffId[device.staffId] = current;
    });
    return { statuses: byStaffId };
  }
);

async function handleStaffMessageCreated(event) {
    const snap = event.data;
    if (!snap) return;

    const data = snap.data() || {};
    if (!shouldProcessStaffPush(data)) {
      return;
    }

    const deviceSnaps = [];
    if (data.audienceVersion === 2) {
      const allDevicesSnap = await db.collection("staffPushDevices")
        .where("enabled", "==", true)
        .get();
      const importantStaffIds = new Set(Array.isArray(data.importantStaffIds) ? data.importantStaffIds : []);
      const managerShouldReceive = data.visibleToManager !== false && ["key", "message"].includes(data.managerPriority);
      allDevicesSnap.docs.forEach(docSnap => {
        const device = docSnap.data() || {};
        if (device.role === "manager" && managerShouldReceive) deviceSnaps.push(docSnap);
        if (device.role === "staff" && (data.pushToAllStaff === true || importantStaffIds.has(device.staffId))) {
          deviceSnaps.push(docSnap);
        }
      });
    } else if (["key", "message"].includes(data.priority) && data.visibleToManager !== false) {
      const managerSnap = await db.collection("staffPushDevices")
        .where("enabled", "==", true)
        .where("role", "==", "manager")
        .get();
      deviceSnaps.push(...managerSnap.docs);
    } else if (!["key", "message"].includes(data.priority)) {
      return;
    }

    if (data.audienceVersion !== 2 && data.recipientStaffId) {
      const staffSnap = await db.collection("staffPushDevices")
        .where("enabled", "==", true)
        .where("staffId", "==", data.recipientStaffId)
        .get();
      deviceSnaps.push(...staffSnap.docs);
    }

    const latestDeviceByKey = new Map();
    for (const docSnap of deviceSnaps) {
      const device = docSnap.data() || {};
      if (!device.token) continue;
      if (data.senderUid && device.uid === data.senderUid) continue;
      if (data.senderStaffId && device.role === "staff" && device.staffId === data.senderStaffId) continue;
      const deviceKey = device.deviceId
        ? `${device.uid || ""}:${device.deviceId}`
        : `${device.uid || ""}:${device.userAgent || ""}`;
      const updatedMs = device.updatedAt?.toMillis ? device.updatedAt.toMillis() : 0;
      const existing = latestDeviceByKey.get(deviceKey);
      if (!existing || updatedMs >= existing.updatedMs) {
        latestDeviceByKey.set(deviceKey, { token: device.token, ref: docSnap.ref, updatedMs });
      }
    }

    const tokenMap = new Map();
    for (const device of latestDeviceByKey.values()) {
      tokenMap.set(device.token, device.ref);
    }
    const tokens = Array.from(tokenMap.keys()).slice(0, 500);
    if (!tokens.length) {
      await snap.ref.set({
        pushStatus: "skipped",
        pushSkippedReason: "no_devices",
        pushCheckedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      return;
    }

    const title = data.title || "Calendar message";
    const senderPrefix = data.senderLabel ? String(data.senderLabel).slice(0, 60) + ": " : "";
    const body = (senderPrefix + String(data.body || "")).slice(0, 180);
    const requestedLink = String(data.notificationLink || "");
    const notificationLink = /^https:\/\/[a-z0-9-]+\.web\.app$/i.test(requestedLink)
      ? requestedLink
      : "https://rosesnails-calendar.web.app";

    const result = await admin.messaging().sendEachForMulticast({
      tokens,
      webpush: {
        fcmOptions: {
          link: notificationLink
        }
      },
      data: {
        notificationId: event.params.id,
        appointmentId: data.entityType === "appointment" ? String(data.entityId || "") : "",
        eventType: String(data.eventType || ""),
        title,
        body,
        senderUid: String(data.senderUid || ""),
        senderStaffId: String(data.senderStaffId || "")
      }
    });

    const invalidTokenCodes = new Set([
      "messaging/invalid-registration-token",
      "messaging/registration-token-not-registered"
    ]);
    await Promise.all(result.responses.map((response, index) => {
      if (response.success) return null;
      const code = response.error?.code || "";
      if (invalidTokenCodes.has(code)) {
        return tokenMap.get(tokens[index])?.set({
          enabled: false,
          disabledAt: FieldValue.serverTimestamp(),
          disabledReason: code
        }, { merge: true });
      }
      return null;
    }));

    await snap.ref.set({
      pushStatus: "sent",
      pushSuccessCount: result.successCount,
      pushFailureCount: result.failureCount,
      pushSentAt: FieldValue.serverTimestamp()
    }, { merge: true });
}

exports.staffNotificationCreated = onDocumentCreated(
  {
    document: "staffNotifications/{id}",
    region: "us-central1",
    maxInstances: 10
  },
  handleStaffMessageCreated
);

exports.staffMessageCreated = onDocumentCreated(
  {
    document: "staffMessages/{id}",
    region: "us-central1",
    maxInstances: 10
  },
  handleStaffMessageCreated
);

async function deleteExpiredStaffMessageBatches(collectionName, now, { batchSize = 400, maxBatches = 10 } = {}) {
  let deleted = 0;
  for (let batchNumber = 0; batchNumber < maxBatches; batchNumber += 1) {
    const snapshot = await db.collection(collectionName)
      .where("expiresAt", "<=", now)
      .limit(batchSize)
      .get();
    if (snapshot.empty) break;
    const batch = db.batch();
    snapshot.docs.forEach(docSnap => batch.delete(docSnap.ref));
    await batch.commit();
    deleted += snapshot.size;
    if (snapshot.size < batchSize) break;
  }
  return deleted;
}

exports.cleanupExpiredStaffNotifications = onSchedule(
  {
    region: "us-central1",
    schedule: "every 24 hours",
    timeZone: "America/Edmonton"
  },
  async () => {
    const now = Timestamp.now();
    const expiredDevices = await db.collection("staffPushDevices")
      .where("expiresAt", "<=", now)
      .limit(200)
      .get();

    await Promise.all([
      deleteExpiredStaffMessageBatches("staffNotifications", now),
      deleteExpiredStaffMessageBatches("staffMessages", now),
      ...expiredDevices.docs.map(docSnap => docSnap.ref.delete())
    ]);
  }
);

exports.cleanupExpiredOnlineBookingVerificationData = onSchedule(
  {
    region: "us-central1",
    schedule: "every 6 hours",
    timeZone: "America/Edmonton"
  },
  async () => {
    const now = Timestamp.now();
    const [challengeSnap, rateSnap] = await Promise.all([
      db.collection(BOOKING_VERIFICATION_COLLECTION)
        .where("cleanupAt", "<=", now)
        .limit(250)
        .get(),
      db.collection(BOOKING_VERIFICATION_RATE_COLLECTION)
        .where("cleanupAt", "<=", now)
        .limit(250)
        .get()
    ]);

    await Promise.all([
      ...challengeSnap.docs.map(docSnap => docSnap.ref.delete()),
      ...rateSnap.docs.map(docSnap => docSnap.ref.delete())
    ]);
  }
);

exports.cleanupExpiredOnlineBookingPhotos = onSchedule(
  {
    region: "us-central1",
    schedule: "every 5 minutes",
    timeZone: "America/Edmonton"
  },
  async () => {
    const collection = db.collection(PHOTO_COLLECTION);
    const snapshots = await Promise.all([
      collection.where("expiresAt", "<=", Timestamp.now()).limit(100).get(),
      collection.where("retentionPolicyVersion", "<", 4).limit(100).get(),
      collection.where("expiresAt", "==", null).limit(100).get()
    ]);
    const candidates = new Map(snapshots.flatMap(snap => snap.docs.map(doc => [doc.id, doc.ref])));
    const results = await Promise.allSettled([...candidates.values()].map(async ref => {
      const claimed = await db.runTransaction(async tx => {
        const data = (await tx.get(ref)).data();
        if (!data) return null;
        if (!["active", "error", "deleting"].includes(data.status)) {
          tx.update(ref, { retentionPolicyVersion: 4, expiresAt: FieldValue.delete() });
          return null;
        }
        const appointmentRef = data.appointmentId ? db.collection("appointments").doc(data.appointmentId) : null;
        const appointment = appointmentRef ? (await tx.get(appointmentRef)).data() : null;
        const deadlineMs = appointment?.photoReviewToken === ref.id
          ? getPhotoRetentionDeadlineMs(appointment) : null;
        if (data.status !== "deleting" && deadlineMs !== null && deadlineMs > Date.now()) {
          tx.update(ref, {
            retentionState: "scheduled_visit",
            retentionPolicyVersion: 4,
            expiresAt: Timestamp.fromMillis(deadlineMs)
          });
          return null;
        }
        tx.update(ref, { status: "deleting", retentionPolicyVersion: 4, expiresAt: Timestamp.now() });
        return { files: data.files || [], appointmentRef };
      });
      if (!claimed) return;
      await deletePhotoFiles(claimed.files);
      await db.runTransaction(async tx => {
        const appointment = claimed.appointmentRef ? (await tx.get(claimed.appointmentRef)).data() : null;
        tx.update(ref, {
          status: "expired",
          retentionState: "expired",
          expiresAt: FieldValue.delete(),
          files: FieldValue.delete(),
          filesDeletedAt: FieldValue.serverTimestamp(),
          expiredAt: FieldValue.serverTimestamp()
        });
        if (appointment?.photoReviewToken === ref.id) {
          tx.update(claimed.appointmentRef, {
            photoRefs: FieldValue.delete(),
            photoLinks: FieldValue.delete(),
            photoReviewToken: FieldValue.delete(),
            photoReviewUrl: FieldValue.delete(),
            photosExpiredAt: FieldValue.serverTimestamp()
          });
        }
      });
    }));
    results.forEach(result => {
      if (result.status === "rejected") console.error("Scheduled booking photo cleanup will retry:", result.reason?.code || "unknown");
    });
  }
);

exports.getOnlineBookingAvailability = onCall(
  {
    region: "us-central1",
    maxInstances: 5,
    secrets: [CLIENT_LOOKUP_PEPPER]
  },
  async (request) => {
    const input = request.data || {};
    const date = assertDate(input.date);
    const requestedGroups = getRequestedServiceGroups(input);

    const requestedDate = getLocalDate(date);
    if (Number.isNaN(requestedDate.getTime())) {
      throw new HttpsError("invalid-argument", "Invalid date.");
    }

    const clientContextPromise = normalizePhone(input.phone) && normalizeClientName(input.client)
      ? readClientContext({
          db,
          pepper: getClientLookupPepper(),
          phone: input.phone,
          clientName: input.client,
          allowCloseNameMatch: true
        })
      : Promise.resolve(null);

    const [staffSnap, appointmentsSnap, offWorkSnap, weeklyOffSnap, clientContext] = await Promise.all([
      db.collection("staff").get(),
      db.collection("appointments").where("date", "==", date).get(),
      db.collection("OffWork").where("date", "==", date).get(),
      db.collection("WeeklyOff").get(),
      clientContextPromise
    ]);

    const staffRecords = getActiveStaffRecords(staffSnap.docs.map(docSnap => ({
      id: docSnap.id,
      ...docSnap.data()
    })));
    const appointments = appointmentsSnap.docs.map(docSnap => ({
      id: docSnap.id,
      ...docSnap.data()
    }));
    const offWorkRecords = offWorkSnap.docs.map(docSnap => ({
      id: docSnap.id,
      ...docSnap.data()
    }));
    const weeklyOffRecords = weeklyOffSnap.docs.map(docSnap => ({
      id: docSnap.id,
      ...docSnap.data()
    }));

    return getAvailabilityForDate({
      date,
      requestedGroups,
      durationInput: {
        selectedServices: Array.isArray(input.selectedServices) ? input.selectedServices : [],
        serviceDetails: input.serviceDetails || ""
      },
      appointments,
      staffRecords,
      offWorkRecords,
      weeklyOffRecords,
      clientSummary: clientContext?.summary || null
    });
  }
);

exports.dashAppointmentWritten = onDocumentWritten(
  {
    document: "appointments/{appointmentId}",
    region: "us-central1",
    maxInstances: 4
  },
  async event => {
    const config = await loadDashConfig(db);
    if (!config.enabled || config.monitorOnly) return { skipped: true, reason: config.monitorOnly ? "monitor_only" : "disabled" };
    const before = event.data?.before?.exists ? event.data.before.data() || {} : null;
    const after = event.data?.after?.exists ? event.data.after.data() || {} : null;
    return enqueueDashSource({
      db,
      FieldValue,
      Timestamp,
      sourceType: "appointment",
      sourceId: event.params.appointmentId,
      before,
      after,
      emitMismatchNotification: true
    });
  }
);

exports.dashOffWorkWritten = onDocumentWritten(
  {
    document: "OffWork/{offWorkId}",
    region: "us-central1",
    maxInstances: 4
  },
  async event => {
    const config = await loadDashConfig(db);
    if (!config.enabled || config.monitorOnly) return { skipped: true, reason: config.monitorOnly ? "monitor_only" : "disabled" };
    const before = event.data?.before?.exists ? event.data.before.data() || {} : null;
    const after = event.data?.after?.exists ? event.data.after.data() || {} : null;
    const effective = after || before || {};
    if (effective.weeklyException === true && effective.weeklyId && effective.date) {
      const weeklyRuleSnap = await db.collection("WeeklyOff").doc(String(effective.weeklyId)).get();
      const weeklyRule = weeklyRuleSnap.exists
        ? { id: weeklyRuleSnap.id, ...weeklyRuleSnap.data() }
        : null;
      const occurrenceId = `weekly_${String(effective.weeklyId)}_${String(effective.date)}`;
      const fallbackOccurrence = {
        id: occurrenceId,
        date: effective.date,
        staffId: effective.staffId,
        allDay: true,
        start: null,
        end: null,
        weeklyRuleId: effective.weeklyId
      };
      const restoredOccurrence = !after && weeklyRule && weeklyRuleActiveOnDate(weeklyRule, effective.date)
        ? makeWeeklyOccurrence(weeklyRule, effective.date)
        : null;
      return enqueueDashSource({
        db,
        FieldValue,
        sourceType: "off_work",
        sourceId: occurrenceId,
        before: fallbackOccurrence,
        after: restoredOccurrence
      });
    }
    return enqueueDashSource({
      db,
      FieldValue,
      sourceType: "off_work",
      sourceId: event.params.offWorkId,
      before,
      after
    });
  }
);

exports.dashWeeklyOffWritten = onDocumentWritten(
  {
    document: "WeeklyOff/{weeklyOffId}",
    region: "us-central1",
    maxInstances: 1,
    timeoutSeconds: 300
  },
  async () => {
    const config = await loadDashConfig(db);
    if (!config.enabled || config.monitorOnly) return { skipped: true, reason: config.monitorOnly ? "monitor_only" : "disabled" };
    return enqueueDashReconciliation({
      db,
      FieldValue,
      horizonDays: config.horizonDays
    });
  }
);

exports.dashStaffMappingWritten = onDocumentWritten(
  {
    document: "dashStaffMappings/{mappingId}",
    region: "us-central1",
    maxInstances: 1,
    timeoutSeconds: 300
  },
  async () => {
    const config = await loadDashConfig(db);
    if (!config.enabled || config.monitorOnly) return { skipped: true, reason: config.monitorOnly ? "monitor_only" : "disabled" };
    return enqueueDashReconciliation({
      db,
      FieldValue,
      horizonDays: config.horizonDays
    });
  }
);

exports.dashSyncConfigWritten = onDocumentWritten(
  {
    document: "dashSyncConfig/runtime",
    region: "us-central1",
    maxInstances: 1,
    timeoutSeconds: 300
  },
  async event => {
    const before = event.data?.before?.exists ? event.data.before.data() || {} : {};
    const after = event.data?.after?.exists ? event.data.after.data() || {} : {};
    if (after.enabled !== true || after.monitorOnly === true) return { skipped: true, reason: after.monitorOnly === true ? "monitor_only" : "disabled" };
    const needsFullQueue = before.enabled !== true ||
      before.writeEnabled !== after.writeEnabled ||
      Number(before.horizonDays || 60) !== Number(after.horizonDays || 60);
    if (!needsFullQueue) return { skipped: true, reason: "no-reconciliation-change" };
    const config = await loadDashConfig(db);
    return enqueueDashReconciliation({
      db,
      FieldValue,
      horizonDays: config.horizonDays
    });
  }
);

exports.dashSyncEveryFifteenMinutes = onSchedule(
  {
    region: "us-central1",
    schedule: "every 15 minutes",
    timeZone: SALON_TIME_ZONE,
    memory: "1GiB",
    timeoutSeconds: 1800,
    maxInstances: 1,
    concurrency: 1,
    secrets: [DASH_BOOKING_EMAIL, DASH_BOOKING_PASSWORD]
  },
  async () => {
    const pollingWindow = getDashPollingWindow(new Date(), SALON_TIME_ZONE);
    if (!pollingWindow.shouldRun) {
      return {
        skipped: true,
        reason: "outside_active_hours",
        phase: pollingWindow.phase
      };
    }
    const config = await loadDashConfig(db);
    if (!config.enabled) return { skipped: true, reason: "disabled" };
    if (pollingWindow.morningReconciliation && config.dailyReconciliationEnabled && !config.monitorOnly) {
      // At 6:00 AM, rebuild today and the new far edge of the rolling window.
      // This keeps recurring WeeklyOff occurrences available in Dash without
      // rescanning all 30 days every morning.
      const today = dateKeyInTimeZone();
      for (const window of getDailyReconciliationWindows(today, config.horizonDays)) {
        await enqueueDashReconciliation({ db, FieldValue, ...window });
      }
    }
    const email = String(DASH_BOOKING_EMAIL.value() || "").trim();
    const password = String(DASH_BOOKING_PASSWORD.value() || "");
    return runDashSyncCycle({
      db,
      FieldValue,
      Timestamp,
      email,
      password,
      config,
      calendarMonitorHorizonDays: pollingWindow.morningReconciliation && config.monitorOnly
        ? config.horizonDays
        : 1
    });
  }
);

exports.createStaffAuthUser = onCall(
  { region: "us-central1" },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "You must be signed in.");
    }

    const callerUid = request.auth.uid;
    const callerSnap = await db.collection("users").doc(callerUid).get();

    if (!callerSnap.exists) {
      throw new HttpsError("permission-denied", "User profile not found.");
    }

    const callerData = callerSnap.data();

    if (callerData.role !== "manager") {
      throw new HttpsError("permission-denied", "Only manager can create staff auth users.");
    }

    const data = request.data || {};
    const email = String(data.email || "").trim().toLowerCase();
    const role = String(data.role || "staff").trim();
    const staffId = data.staffId ? String(data.staffId) : null;
    const staffName = String(data.staffName || "Team member").trim();

    if (!email) {
      throw new HttpsError("invalid-argument", "Email is required.");
    }

    let userRecord;
    let isNewUser = false;

    try {
      userRecord = await admin.auth().getUserByEmail(email);
    } catch (error) {
      if (error.code === "auth/user-not-found") {
        userRecord = await admin.auth().createUser({
          email: email
        });
        isNewUser = true;
      } else {
        throw error;
      }
    }

    const userRef = db.collection("users").doc(userRecord.uid);
    const staffRef = staffId ? db.collection("staff").doc(staffId) : null;
    const [existingUserSnap, existingStaffSnap] = await Promise.all([
      userRef.get(),
      staffRef ? staffRef.get() : Promise.resolve(null)
    ]);
    const existingUser = existingUserSnap.exists ? existingUserSnap.data() : {};
    const isNewStaffLink = Boolean(
      staffId &&
      !existingStaffSnap?.exists &&
      String(existingUser.staffId || "") !== staffId
    );
    const userUpdate = { email, role, staffId };
    if (isNewStaffLink) {
      userUpdate.staffOnboardingVersion = STAFF_ONBOARDING_VERSION;
      userUpdate.staffOnboardingCompletedVersion = null;
      userUpdate.staffOnboardingSnoozedUntil = null;
      userUpdate.staffOnboardingCreatedAt = FieldValue.serverTimestamp();
    }

    await userRef.set(userUpdate, { merge: true });

    let welcomeQueued = false;
    if (isNewStaffLink) {
      const welcome = buildStaffWelcomeEmail({
        staffName,
        email,
        calendarUrl: STAFF_CALENDAR_URL
      });
      try {
        const welcomeId = `staff-welcome-${userRecord.uid}-${staffId}`;
        await db.collection(EMAIL_QUEUE_COLLECTION).doc(welcomeId).set({
          status: "pending",
          to: email,
          fromName: EMAIL_FROM_NAME,
          fromEmail: EMAIL_FROM_EMAIL,
          subject: welcome.subject,
          text: welcome.text,
          html: welcome.html,
          eventType: "staff_welcome",
          entityType: "staff",
          entityId: staffId,
          staffId,
          staffName,
          createdAt: FieldValue.serverTimestamp(),
          source: "staffSettings"
        });
        welcomeQueued = true;
      } catch (welcomeError) {
        console.error("Staff welcome email queue error:", welcomeError);
      }
    }

    return {
      ok: true,
      uid: userRecord.uid,
      isNewUser,
      isNewStaffLink,
      shouldSendPasswordReset: isNewStaffLink || isNewUser,
      welcomeQueued
    };
  }
);

exports.setStaffOnboardingState = onCall(
  { region: "us-central1" },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "You must be signed in.");
    }
    const data = request.data || {};
    const version = String(data.version || "");
    const action = String(data.action || "");
    if (version !== STAFF_ONBOARDING_VERSION) {
      throw new HttpsError("invalid-argument", "Unsupported onboarding version.");
    }
    if (action !== "complete" && action !== "snooze") {
      throw new HttpsError("invalid-argument", "Unsupported onboarding action.");
    }

    const userRef = db.collection("users").doc(request.auth.uid);
    const userSnap = await userRef.get();
    if (!userSnap.exists) {
      throw new HttpsError("permission-denied", "User profile not found.");
    }

    if (action === "complete") {
      await userRef.set({
        staffOnboardingCompletedVersion: version,
        staffOnboardingCompletedAt: FieldValue.serverTimestamp(),
        staffOnboardingSnoozedUntil: null
      }, { merge: true });
    } else {
      await userRef.set({
        staffOnboardingSnoozedUntil: Timestamp.fromMillis(Date.now() + 4 * 60 * 60 * 1000),
        staffOnboardingSnoozedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }

    return { ok: true, action, version };
  }
);

exports.setReleaseNoticeState = onCall(
  { region: "us-central1", invoker: "public" },
  async request => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "You must be signed in.");
    }
    const version = String(request.data?.version || "");
    const action = String(request.data?.action || "");
    if (version !== RELEASE_NOTICE_VERSION) {
      throw new HttpsError("invalid-argument", "Unsupported update notice version.");
    }
    if (action !== "dismiss" && action !== "snooze") {
      throw new HttpsError("invalid-argument", "Unsupported update notice action.");
    }

    const userRef = db.collection("users").doc(request.auth.uid);
    const userSnap = await userRef.get();
    if (!userSnap.exists) {
      throw new HttpsError("permission-denied", "User profile not found.");
    }

    if (action === "dismiss") {
      await userRef.set({
        releaseNoticeDismissedVersion: version,
        releaseNoticeDismissedAt: FieldValue.serverTimestamp(),
        releaseNoticeSnoozedUntil: null
      }, { merge: true });
    } else {
      await userRef.set({
        releaseNoticeSnoozedUntil: Timestamp.fromMillis(Date.now() + 4 * 60 * 60 * 1000),
        releaseNoticeSnoozedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }

    return { ok: true, action, version };
  }
);
