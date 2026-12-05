"use strict";

const {
  appointmentToDashBlock,
  buildDashAppointment,
  buildDashStaffMessage,
  buildQueueId,
  findDashRequestConflict,
  getDashRequestDocumentId,
  minutesToTime,
  offWorkToDashBlock,
  resolveDashStaff,
  resolveLocalStaffForDashName,
  slotToMinutes
} = require("./dash-sync-core");
const { buildDashAuditPlan } = require("./dash-audit-core");
const {
  buildScheduleSlots,
  cloneSlots,
  getScheduleId,
  releaseAppointmentFromSlots,
  reserveAppointmentSlots
} = require("./appointment-schedule");
const {
  createAuthenticatedDashPage,
  createDashBrowserClient,
  launchDashBrowser
} = require("./dash-browser");
const {
  applyClientIdentityPlan,
  identityFromPrivateData,
  planExternalClientIdentityInTransaction,
  writeClientAppointmentRecords
} = require("./client-history-store");
const { dedupeWeeklyOffRules } = require("./weekly-off-dedupe-core");
const { getBookingDurationDecision } = require("./booking-duration");
const {
  appointmentToDuplicateCandidate,
  buildPossibleDuplicateBookingWarning,
  dashReceiptToDuplicateCandidate,
  findPossibleDuplicateBookings,
  getDuplicateBookingDateRange
} = require("./possible-duplicate-booking");

const ANYONE_ID = "anyone";
const DASH_QUEUE_COLLECTION = "dashSyncQueue";
const DASH_LINK_COLLECTION = "dashSyncLinks";
const DASH_RECEIPT_COLLECTION = "dashIncomingReceipts";
const DASH_RUN_COLLECTION = "dashSyncRuns";
const DASH_CONFIG_COLLECTION = "dashSyncConfig";
const DASH_MAPPING_COLLECTION = "dashStaffMappings";
const DASH_ISSUE_COLLECTION = "dashSyncIssues";
const DASH_AUDIT_COLLECTION = "dashSyncAudits";
const APPOINTMENT_SCHEDULE_COLLECTION = "appointmentSchedules";
const STAFF_MESSAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_HORIZON_DAYS = 30;
const DEFAULT_QUEUE_LIMIT = 25;
const DASH_OUTBOUND_MISMATCH_REASONS = new Set([
  "dash-origin-shorter",
  "dash-origin-placement-changed"
]);

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function sanitizeError(error) {
  return String(error?.message || error || "Unknown Dash sync error")
    .replace(/password|secret|credential/gi, "protected value")
    .slice(0, 500);
}

function formatAppointmentInterval(date, start, duration) {
  const startSlot = Number(start);
  const slotCount = Number(duration);
  if (!date || !Number.isInteger(startSlot) || !Number.isInteger(slotCount) || slotCount < 1) {
    return String(date || "Unknown date");
  }
  const startMinutes = slotToMinutes(startSlot);
  return `${date}, ${minutesToTime(startMinutes)}-${minutesToTime(startMinutes + slotCount * 15)}`;
}

function buildDashOutboundMismatchMessage(appointment, localStaff, reason) {
  const client = String(appointment?.client || "A client").trim() || "A client";
  const roseStaff = String(localStaff?.name || localStaff?.displayName || "technician").trim();
  const dashStaff = String(appointment?.dashOriginStaffName || roseStaff).trim();
  const roseInterval = formatAppointmentInterval(
    appointment?.date,
    appointment?.start,
    appointment?.duration
  );
  const dashInterval = formatAppointmentInterval(
    appointment?.dashOriginDate || appointment?.date,
    appointment?.dashOriginStart,
    appointment?.dashOriginDuration
  );
  const explanation = reason === "dash-origin-shorter"
    ? `${client}'s time in Calendar is shorter than the confirmed Dash Booking appointment.`
    : `${client}'s date, time, or technician in Calendar no longer matches Dash Booking.`;
  return [
    "DASH BOOKING TIME MISMATCH",
    explanation,
    "",
    `Calendar: ${roseInterval} · ${roseStaff}`,
    `Dash Booking: ${dashInterval} · ${dashStaff}`,
    "",
    "Dash Booking was not changed. Please check this appointment manually."
  ].join("\n");
}

function isTerminalIncomingStatus(value) {
  return [
    "imported",
    "canceled",
    "rescheduled",
    "conflict",
    "duplicate",
    "alerted",
    "monitor_ignored",
    "calendar_alerted",
    "matched_existing",
    "baseline",
    "baseline_parse_error"
  ].includes(String(value || ""));
}

function isTerminalReceiptForDashBooking(receipt, dashBookingId) {
  const expectedId = String(dashBookingId || "").trim();
  if (!expectedId) return false;
  return (
    String(receipt?.dashBookingId || "").trim() === expectedId &&
    isTerminalIncomingStatus(receipt?.status)
  );
}

function canRetryDashImportReceipt(status, allowUserRequestedRetry = false) {
  return allowUserRequestedRetry && [
    "alerted",
    "calendar_alerted",
    "conflict"
  ].includes(String(status || ""));
}

function getDashMonitorIgnoreReason(detail, now = new Date()) {
  if (!detail) return "missing_detail";
  if (String(detail.dashStatus || "confirmed") !== "confirmed") return "appointment_not_active";
  const appointmentDate = String(detail.date || "").trim();
  if (appointmentDate && appointmentDate < dateKeyInTimeZone(now)) return "past_appointment";
  return "";
}

function buildDefaultConfig(raw = {}) {
  const monitorOnly = raw.monitorOnly === true;
  return {
    enabled: raw.enabled === true,
    writeEnabled: !monitorOnly && raw.writeEnabled === true,
    inboundEnabled: raw.inboundEnabled === true,
    monitorOnly,
    inboundBaselineComplete: raw.inboundBaselineComplete === true,
    initialApplyEnabled: raw.initialApplyEnabled === true,
    dailyReconciliationEnabled: raw.dailyReconciliationEnabled !== false,
    horizonDays: clampInteger(raw.horizonDays, 1, 30, DEFAULT_HORIZON_DAYS),
    queueLimit: clampInteger(raw.queueLimit, 1, 50, DEFAULT_QUEUE_LIMIT)
  };
}

function dashCycleNeedsBrowser(config, hasPendingQueue) {
  return config.inboundEnabled === true || (
    config.writeEnabled === true && hasPendingQueue === true
  );
}

function resolveStableDashLink(result = {}, existingLink = {}) {
  const dashBlockId = String(result.dashBlockId || existingLink?.dashBlockId || "").trim();
  const editUrl = String(result.editUrl || existingLink?.editUrl || "").trim();
  return dashBlockId && editUrl ? { dashBlockId, editUrl } : null;
}

function getDashPollingWindow(date = new Date(), timeZone = "America/Edmonton") {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const hour = Number(values.hour);
  const minute = Number(values.minute);
  // Firebase's "every 15 minutes" scheduler keeps its deployment-time
  // minute offset (for example :02/:17/:32/:47), so do not require exact
  // wall-clock quarter hours here. The first invocation in each morning
  // hour is the one that falls within minutes 00-14.
  const firstInvocationOfHour = minute < 15;
  const morningReconciliation = hour === 6 && firstInvocationOfHour;
  const morningHourly = hour >= 6 && hour < 9 && firstInvocationOfHour;
  const businessQuarterHour = (
    (hour >= 9 && hour < 19) ||
    (hour === 19 && firstInvocationOfHour)
  );
  const shouldRun = morningHourly || businessQuarterHour;

  return {
    shouldRun,
    morningReconciliation,
    hour,
    minute,
    phase: morningReconciliation
      ? "morning_reconciliation"
      : morningHourly
        ? "morning_hourly"
        : businessQuarterHour
          ? "business_quarter_hour"
          : "closed"
  };
}

function getReconciliationRange(startDate, horizonDays = DEFAULT_HORIZON_DAYS) {
  const dayCount = clampInteger(horizonDays, 1, 30, DEFAULT_HORIZON_DAYS);
  return {
    startDate,
    endDate: addDateKeyDays(startDate, dayCount - 1),
    horizonDays: dayCount
  };
}

function getDailyReconciliationWindows(today, horizonDays = DEFAULT_HORIZON_DAYS) {
  const range = getReconciliationRange(today, horizonDays);
  const edgeDate = range.endDate;
  const windows = [{ startDate: today, horizonDays: 1, purpose: "today" }];
  if (edgeDate !== today) {
    windows.push({ startDate: edgeDate, horizonDays: 1, purpose: "rolling_edge" });
  }
  return windows;
}

async function loadDashConfig(db) {
  const snapshot = await db.collection(DASH_CONFIG_COLLECTION).doc("runtime").get();
  return buildDefaultConfig(snapshot.exists ? snapshot.data() : {});
}

async function loadDashMappings(db) {
  const snapshot = await db.collection(DASH_MAPPING_COLLECTION).get();
  const mappings = {};
  snapshot.docs.forEach(docSnap => {
    const data = docSnap.data() || {};
    const localStaffId = String(data.localStaffId || docSnap.id || "").trim();
    if (!localStaffId) return;
    mappings[localStaffId] = data;
  });
  return mappings;
}

async function loadLocalStaff(db, staffId) {
  if (staffId === ANYONE_ID) return { id: ANYONE_ID, name: "Anyone", active: true };
  if (!staffId) return null;
  const snapshot = await db.collection("staff").doc(staffId).get();
  return snapshot.exists ? { id: snapshot.id, ...snapshot.data() } : null;
}

async function enqueueDashSource({
  db,
  FieldValue,
  Timestamp = null,
  sourceType,
  sourceId,
  before = null,
  after = null,
  localStaffOverride = undefined,
  mappingsOverride = undefined,
  emitMismatchNotification = false,
  staffRecordsOverride = undefined
}) {
  const effective = after || before || {};
  const localStaff = localStaffOverride === undefined
    ? await loadLocalStaff(db, effective.staffId)
    : localStaffOverride;
  const mappings = mappingsOverride === undefined
    ? await loadDashMappings(db)
    : mappingsOverride;
  const source = after ? { id: sourceId, ...after } : null;
  let desiredResult = sourceType === "off_work"
    ? offWorkToDashBlock(source, localStaff, mappings)
    : appointmentToDashBlock(source, localStaff, mappings);
  if (desiredResult.ok && source.date < dateKeyInTimeZone()) {
    desiredResult = { ok: false, reason: "historical-date" };
  }
  const queueRef = db.collection(DASH_QUEUE_COLLECTION).doc(buildQueueId(sourceType, sourceId));
  const issueRef = db.collection(DASH_ISSUE_COLLECTION).doc(queueRef.id);
  const mismatchReason = DASH_OUTBOUND_MISMATCH_REASONS.has(desiredResult.reason);
  const trackedIssueReason = ["unmapped-staff", "missing-local-staff"].includes(desiredResult.reason) || mismatchReason;
  let mismatchNotification = null;
  if (mismatchReason && emitMismatchNotification) {
    let staffRecords = staffRecordsOverride;
    if (staffRecords === undefined) {
      const staffSnap = await db.collection("staff").get();
      staffRecords = staffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
    }
    mismatchNotification = {
      staffRecords: [
        { id: ANYONE_ID, name: "Anyone", active: true },
        ...(Array.isArray(staffRecords) ? staffRecords : [])
      ],
      message: buildDashOutboundMismatchMessage(effective, localStaff, desiredResult.reason)
    };
  }

  await db.runTransaction(async transaction => {
    const current = await transaction.get(queueRef);
    const currentIssue = trackedIssueReason ? await transaction.get(issueRef) : null;
    const version = Number(current.data()?.version || 0) + 1;
    transaction.set(queueRef, {
      sourceType,
      sourceId,
      date: String(effective.date || desiredResult.block?.date || ""),
      action: desiredResult.ok ? "upsert" : "delete",
      desired: desiredResult.ok ? desiredResult.block : null,
      reason: desiredResult.ok ? null : desiredResult.reason,
      status: "pending",
      attempts: 0,
      version,
      queuedAt: current.exists ? (current.data()?.queuedAt || FieldValue.serverTimestamp()) : FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      lastError: FieldValue.delete(),
      lastAttemptAt: FieldValue.delete()
    }, { merge: true });

    if (trackedIssueReason) {
      const previousIssue = currentIssue?.exists ? currentIssue.data() || {} : {};
      const sameMismatch = previousIssue.reason === desiredResult.reason;
      const shouldNotify = mismatchReason && emitMismatchNotification && (
        !sameMismatch || previousIssue.notificationSent !== true
      );
      transaction.set(issueRef, {
        sourceType,
        sourceId,
        staffId: String(effective.staffId || ""),
        staffName: String(localStaff?.name || localStaff?.displayName || ""),
        reason: desiredResult.reason,
        date: String(effective.date || ""),
        roseStart: Number.isInteger(Number(effective.start)) ? Number(effective.start) : null,
        roseDuration: Number.isInteger(Number(effective.duration)) ? Number(effective.duration) : null,
        dashDate: String(effective.dashOriginDate || effective.date || ""),
        dashStart: Number.isInteger(Number(effective.dashOriginStart)) ? Number(effective.dashOriginStart) : null,
        dashDuration: Number.isInteger(Number(effective.dashOriginDuration)) ? Number(effective.dashOriginDuration) : null,
        notificationSent: mismatchReason
          ? (shouldNotify || (sameMismatch && previousIssue.notificationSent === true))
          : false,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      if (shouldNotify && mismatchNotification) {
        const eventDocumentId = `dash_outbound_mismatch_${sourceId}`;
        const eventType = "dash_appointment_time_mismatch";
        transaction.set(db.collection("staffMessages").doc(eventDocumentId), buildDashMessageDoc({
          FieldValue,
          Timestamp,
          message: mismatchNotification.message,
          eventType,
          entityType: "appointment",
          entityId: sourceId,
          staffId: String(effective.staffId || ""),
          staffName: String(localStaff?.name || localStaff?.displayName || ""),
          staffRecords: mismatchNotification.staffRecords,
          conflict: true
        }));
        transaction.set(db.collection("activityLog").doc(eventDocumentId), buildDashActivityLogDoc({
          FieldValue,
          detail: {
            date: String(effective.date || ""),
            client: String(effective.client || ""),
            service: String(effective.note || "")
          },
          eventType,
          entityType: "appointment",
          entityId: sourceId,
          staffId: String(effective.staffId || ""),
          message: mismatchNotification.message
        }));
      }
    } else {
      transaction.delete(issueRef);
    }
  });

  return {
    queueId: queueRef.id,
    action: desiredResult.ok ? "upsert" : "delete",
    reason: desiredResult.ok ? null : desiredResult.reason
  };
}

async function recordQueueFailure({ db, FieldValue, queueRef, expectedVersion, error }) {
  await db.runTransaction(async transaction => {
    const current = await transaction.get(queueRef);
    if (!current.exists || Number(current.data()?.version || 0) !== Number(expectedVersion)) return;
    transaction.set(queueRef, {
      status: "pending",
      attempts: FieldValue.increment(1),
      lastError: sanitizeError(error),
      lastAttemptAt: FieldValue.serverTimestamp()
    }, { merge: true });
  });
}

async function markQueueDryRun({ db, FieldValue, queueRef, expectedVersion, previewAction }) {
  await db.runTransaction(async transaction => {
    const current = await transaction.get(queueRef);
    if (!current.exists || Number(current.data()?.version || 0) !== Number(expectedVersion)) return;
    transaction.set(queueRef, {
      status: "dry_run",
      previewAction,
      previewedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  });
}

async function finishQueueItem({ db, queueRef, expectedVersion, linkRef, linkData = null }) {
  await db.runTransaction(async transaction => {
    const current = await transaction.get(queueRef);
    if (!current.exists) return;
    const versionMatches = Number(current.data()?.version || 0) === Number(expectedVersion);
    // The source may change while the browser is saving. Preserve the block
    // identity produced by this attempt even when the queue version advanced;
    // the newer pending version can then update/delete that exact block rather
    // than leaking an orphaned closure in Dash.
    if (linkRef && linkData) transaction.set(linkRef, linkData, { merge: true });
    if (linkRef && linkData === false) transaction.delete(linkRef);
    if (versionMatches) transaction.delete(queueRef);
  });
}

async function processDashQueue({ db, FieldValue, client, dryRun, limit = DEFAULT_QUEUE_LIMIT }) {
  const snapshot = await db.collection(DASH_QUEUE_COLLECTION)
    .where("status", "==", "pending")
    .orderBy("date", "asc")
    .limit(limit)
    .get();
  const report = { scanned: snapshot.size, created: 0, adopted: 0, updated: 0, recreated: 0, replaced: 0, deleted: 0, noop: 0, failed: 0, dryRun: 0 };

  for (const queueDoc of snapshot.docs) {
    const queue = queueDoc.data() || {};
    const linkRef = db.collection(DASH_LINK_COLLECTION).doc(queueDoc.id);
    try {
      const linkSnap = await linkRef.get();
      const link = linkSnap.exists ? linkSnap.data() || {} : null;

      if (queue.action === "delete") {
        if (!link) {
          report.noop += 1;
          await finishQueueItem({ db, queueRef: queueDoc.ref, expectedVersion: queue.version });
          continue;
        }
        const result = await client.deleteBlock(link);
        if (result.dryRun) {
          report.dryRun += 1;
          await markQueueDryRun({
            db,
            FieldValue,
            queueRef: queueDoc.ref,
            expectedVersion: queue.version,
            previewAction: "delete"
          });
          continue;
        }
        report.deleted += 1;
        await finishQueueItem({
          db,
          queueRef: queueDoc.ref,
          expectedVersion: queue.version,
          linkRef,
          linkData: false
        });
        continue;
      }

      const desired = queue.desired;
      if (!desired?.fingerprint) {
        report.noop += 1;
        await finishQueueItem({ db, queueRef: queueDoc.ref, expectedVersion: queue.version });
        continue;
      }
      if (link?.fingerprint === desired.fingerprint && resolveStableDashLink({}, link)) {
        report.noop += 1;
        await finishQueueItem({ db, queueRef: queueDoc.ref, expectedVersion: queue.version });
        continue;
      }

      const result = link
        ? await client.updateBlock(link, desired)
        : await client.createBlock(desired);
      if (result.dryRun || dryRun) {
        report.dryRun += 1;
        await markQueueDryRun({
          db,
          FieldValue,
          queueRef: queueDoc.ref,
          expectedVersion: queue.version,
          previewAction: result.action || (link ? "update" : "create")
        });
        continue;
      }

      const action = result.action || (link ? "updated" : "created");
      const stableLink = resolveStableDashLink(result, link);
      if (!stableLink) {
        const error = new Error("Dash Block Time was saved but its stable id could not be verified.");
        error.code = "DASH_BLOCK_ID_MISSING";
        throw error;
      }
      if (action === "created") report.created += 1;
      else if (action === "adopted") report.adopted += 1;
      else if (action === "recreated") report.recreated += 1;
      else if (action === "replaced") report.replaced += 1;
      else report.updated += 1;
      await finishQueueItem({
        db,
        queueRef: queueDoc.ref,
        expectedVersion: queue.version,
        linkRef,
        linkData: {
          sourceType: queue.sourceType,
          sourceId: queue.sourceId,
          ...desired,
          ...stableLink,
          syncedAt: FieldValue.serverTimestamp(),
          lastAction: action
        }
      });
    } catch (error) {
      report.failed += 1;
      await recordQueueFailure({
        db,
        FieldValue,
        queueRef: queueDoc.ref,
        expectedVersion: queue.version,
        error
      });
    }
  }
  return report;
}

function dateKeyInTimeZone(date = new Date(), timeZone = "America/Edmonton") {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addDateKeyDays(dateKey, days) {
  const [year, month, day] = String(dateKey).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + Number(days || 0), 12));
  return [date.getUTCFullYear(), String(date.getUTCMonth() + 1).padStart(2, "0"), String(date.getUTCDate()).padStart(2, "0")].join("-");
}

function minutesInTimeZone(date = new Date(), timeZone = "America/Edmonton") {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return Number(values.hour) * 60 + Number(values.minute);
}

function blockEndsAfterMinute(block, minute) {
  if (!block?.end) return false;
  const match = String(block.end).match(/^(\d{2}):(\d{2})$/);
  if (!match) return false;
  return Number(match[1]) * 60 + Number(match[2]) > Number(minute);
}

function weekdayForDateKey(dateKey) {
  return new Date(`${dateKey}T12:00:00Z`).getUTCDay();
}

function weeklyRuleActiveOnDate(rule, dateKey) {
  if (rule.enabled === false || Number(rule.weekday) !== weekdayForDateKey(dateKey)) return false;
  if (rule.startDate && dateKey < rule.startDate) return false;
  if (rule.endDate && dateKey > rule.endDate) return false;
  return true;
}

function makeWeeklyOccurrence(rule, dateKey) {
  return {
    id: `weekly_${rule.id}_${dateKey}`,
    date: dateKey,
    staffId: rule.staffId,
    allDay: rule.allDay === true,
    start: rule.allDay === true ? null : Number(rule.start),
    end: rule.allDay === true ? null : Number(rule.end),
    weeklyRuleId: rule.id
  };
}

function weeklyRuleFromSnapshot(docSnap) {
  return {
    id: docSnap.id,
    ...docSnap.data(),
    __createTime: typeof docSnap.createTime?.toMillis === "function"
      ? docSnap.createTime.toMillis()
      : 0,
    __updateTime: typeof docSnap.updateTime?.toMillis === "function"
      ? docSnap.updateTime.toMillis()
      : 0
  };
}

async function collectDashAuditState({
  db,
  startDate,
  endDate,
  now = new Date(),
  timeZone = "America/Edmonton"
}) {
  const [appointmentSnap, offWorkSnap, weeklySnap, staffSnap, mappings] = await Promise.all([
    db.collection("appointments").where("date", ">=", startDate).where("date", "<=", endDate).get(),
    db.collection("OffWork").where("date", ">=", startDate).where("date", "<=", endDate).get(),
    db.collection("WeeklyOff").get(),
    db.collection("staff").get(),
    loadDashMappings(db)
  ]);
  const staffRecords = [
    { id: ANYONE_ID, name: "Anyone", active: true },
    ...staffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }))
  ];
  const staffById = new Map(staffRecords.map(staff => [staff.id, staff]));
  const localAppointments = appointmentSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
  const offWorkDocs = offWorkSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
  const desiredBlocks = [];
  const today = dateKeyInTimeZone(now, timeZone);
  const currentMinute = minutesInTimeZone(now, timeZone);

  const includeDesired = result => {
    if (!result?.ok) return;
    if (result.block.date === today && !blockEndsAfterMinute(result.block, currentMinute)) return;
    desiredBlocks.push(result.block);
  };

  for (const appointment of localAppointments) {
    includeDesired(appointmentToDashBlock(
      appointment,
      staffById.get(appointment.staffId) || null,
      mappings
    ));
  }
  for (const record of offWorkDocs) {
    if (record.weeklyException === true) continue;
    includeDesired(offWorkToDashBlock(
      record,
      staffById.get(record.staffId) || null,
      mappings
    ));
  }
  const exceptions = new Set(offWorkDocs
    .filter(record => record.weeklyException === true && record.weeklyId)
    .map(record => `${record.weeklyId}__${record.date}`));
  const weeklyDedupe = dedupeWeeklyOffRules(
    weeklySnap.docs.map(weeklyRuleFromSnapshot),
    { asOfDate: startDate }
  );
  const weeklyRules = weeklyDedupe.records;
  const days = Math.max(0, Math.round((Date.parse(`${endDate}T12:00:00Z`) - Date.parse(`${startDate}T12:00:00Z`)) / 86400000));
  for (let offset = 0; offset <= days; offset += 1) {
    const date = addDateKeyDays(startDate, offset);
    for (const rule of weeklyRules) {
      if (!weeklyRuleActiveOnDate(rule, date)) continue;
      if (exceptions.has(`${rule.id}__${date}`)) continue;
      const occurrence = makeWeeklyOccurrence(rule, date);
      includeDesired(offWorkToDashBlock(
        occurrence,
        staffById.get(occurrence.staffId) || null,
        mappings
      ));
    }
  }
  const relevantAppointments = localAppointments.filter(appointment => {
    if (appointment.date !== today) return true;
    const endMinute = 8 * 60 + (Number(appointment.start) + Number(appointment.duration || 1)) * 15;
    return endMinute > currentMinute;
  });
  return {
    localAppointments: relevantAppointments,
    desiredBlocks,
    staffRecords,
    mappings,
    counts: {
      appointmentDocuments: appointmentSnap.size,
      offWorkDocuments: offWorkSnap.size,
      weeklyRuleDocuments: weeklySnap.size,
      weeklyRules: weeklyRules.length,
      duplicateWeeklyRules: weeklyDedupe.plan.deletionCount
    }
  };
}

async function runDashAudit({
  db,
  FieldValue,
  client,
  startDate = dateKeyInTimeZone(),
  horizonDays = DEFAULT_HORIZON_DAYS,
  requestedBy = ""
}) {
  const range = getReconciliationRange(startDate, horizonDays);
  const safeHorizon = range.horizonDays;
  const endDate = range.endDate;
  const now = new Date();
  const today = dateKeyInTimeZone(now);
  const currentMinute = minutesInTimeZone(now);
  const local = await collectDashAuditState({ db, startDate, endDate, now });
  const observed = await client.readCalendarRange({ startDate, endDate });
  const dashAppointments = observed.appointments.map(detail => {
    const localStaff = resolveLocalStaffForDashName(local.staffRecords, detail.staffName, local.mappings);
    const mapping = localStaff ? resolveDashStaff(localStaff, local.mappings) : null;
    return {
      ...detail,
      localStaffId: localStaff?.id || "",
      dashStaffId: mapping?.ok ? mapping.dashStaffId : ""
    };
  }).filter(detail => {
    if (detail.dashStatus === "canceled") return false;
    if (detail.date !== today) return true;
    return 8 * 60 + (Number(detail.start) + Number(detail.duration || 1)) * 15 > currentMinute;
  });
  const dashBlocks = observed.blocks.map(block => {
    const localStaff = resolveLocalStaffForDashName(local.staffRecords, block.dashStaffName, local.mappings);
    const mapping = localStaff ? resolveDashStaff(localStaff, local.mappings) : null;
    return {
      ...block,
      localStaffId: localStaff?.id || "",
      dashStaffId: mapping?.ok ? mapping.dashStaffId : ""
    };
  }).filter(block => block.date !== today || blockEndsAfterMinute(block, currentMinute));
  const plan = buildDashAuditPlan({
    startDate,
    endDate,
    localAppointments: local.localAppointments,
    desiredBlocks: local.desiredBlocks,
    dashAppointments,
    dashBlocks,
    dashWorkingStaffByDate: Object.fromEntries((observed.days || []).map(day => [
      String(day.date || ""),
      Array.isArray(day.workingStaffNames) ? day.workingStaffNames : []
    ]))
  });
  const auditRef = db.collection(DASH_AUDIT_COLLECTION).doc();
  const report = {
    ...plan,
    auditId: auditRef.id,
    requestedBy: String(requestedBy || ""),
    createdAt: FieldValue.serverTimestamp(),
    completedAt: FieldValue.serverTimestamp(),
    status: "complete",
    readOnly: true,
    writesPerformed: 0,
    localCounts: local.counts,
    observedDays: observed.days
  };
  await auditRef.set(report);
  return { ...report, createdAt: null, completedAt: null };
}

async function runDashAuditWithBrowser({
  db,
  FieldValue,
  email,
  password,
  startDate,
  horizonDays = DEFAULT_HORIZON_DAYS,
  requestedBy = "",
  executablePath = ""
}) {
  if (!String(email || "").trim() || !String(password || "")) {
    throw new Error("Dash Booking protected sign-in values are not configured.");
  }
  const browser = await launchDashBrowser({ executablePath });
  try {
    const page = await createAuthenticatedDashPage(browser, { email, password });
    const client = createDashBrowserClient(page, { dryRun: true });
    return runDashAudit({
      db,
      FieldValue,
      client,
      startDate,
      horizonDays,
      requestedBy
    });
  } finally {
    await browser.close();
  }
}

async function enqueueDashReconciliation({
  db,
  FieldValue,
  horizonDays = DEFAULT_HORIZON_DAYS,
  startDate = "",
  today = ""
}) {
  const rangeStart = String(startDate || today || dateKeyInTimeZone());
  const range = getReconciliationRange(rangeStart, horizonDays);
  const dayCount = range.horizonDays;
  const endDate = range.endDate;
  const [appointmentSnap, offWorkSnap, weeklySnap, linkSnap, staffSnap, mappings] = await Promise.all([
    db.collection("appointments").where("date", ">=", rangeStart).where("date", "<=", endDate).get(),
    db.collection("OffWork").where("date", ">=", rangeStart).where("date", "<=", endDate).get(),
    db.collection("WeeklyOff").get(),
    db.collection(DASH_LINK_COLLECTION).where("date", ">=", rangeStart).where("date", "<=", endDate).get(),
    db.collection("staff").get(),
    loadDashMappings(db)
  ]);
  const desiredKeys = new Set();
  const jobs = [];
  const staffById = new Map(staffSnap.docs.map(docSnap => [
    docSnap.id,
    { id: docSnap.id, ...docSnap.data() }
  ]));
  staffById.set(ANYONE_ID, { id: ANYONE_ID, name: "Anyone", active: true });

  for (const docSnap of appointmentSnap.docs) {
    desiredKeys.add(buildQueueId("appointment", docSnap.id));
    jobs.push({
      sourceType: "appointment",
      sourceId: docSnap.id,
      after: docSnap.data()
    });
  }

  const offWorkDocs = offWorkSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
  for (const record of offWorkDocs) {
    if (record.weeklyException === true) continue;
    desiredKeys.add(buildQueueId("off_work", record.id));
    jobs.push({
      sourceType: "off_work",
      sourceId: record.id,
      after: record
    });
  }

  const exceptions = new Set(offWorkDocs
    .filter(record => record.weeklyException === true && record.weeklyId)
    .map(record => `${record.weeklyId}__${record.date}`));
  const weeklyDedupe = dedupeWeeklyOffRules(
    weeklySnap.docs.map(weeklyRuleFromSnapshot),
    { asOfDate: rangeStart }
  );
  const weeklyRules = weeklyDedupe.records;
  for (let offset = 0; offset < dayCount; offset += 1) {
    const dateKey = addDateKeyDays(rangeStart, offset);
    for (const rule of weeklyRules) {
      if (!weeklyRuleActiveOnDate(rule, dateKey)) continue;
      if (exceptions.has(`${rule.id}__${dateKey}`)) continue;
      const occurrence = makeWeeklyOccurrence(rule, dateKey);
      desiredKeys.add(buildQueueId("off_work", occurrence.id));
      jobs.push({
        sourceType: "off_work",
        sourceId: occurrence.id,
        after: occurrence
      });
    }
  }

  // Reconciliation can cover hundreds of future records. Reuse the same
  // staff/mapping snapshots and write in bounded parallel batches.
  for (let index = 0; index < jobs.length; index += 20) {
    await Promise.all(jobs.slice(index, index + 20).map(job => enqueueDashSource({
      db,
      FieldValue,
      ...job,
      localStaffOverride: staffById.get(job.after?.staffId) || null,
      mappingsOverride: mappings
    })));
  }

  let cleanupQueued = 0;
  for (const linkDoc of linkSnap.docs) {
    const link = linkDoc.data() || {};
    if (link.date && (link.date < rangeStart || link.date > endDate)) continue;
    if (desiredKeys.has(linkDoc.id)) continue;
    await db.collection(DASH_QUEUE_COLLECTION).doc(linkDoc.id).set({
      sourceType: link.sourceType || "appointment",
      sourceId: link.sourceId || "",
      date: String(link.date || ""),
      action: "delete",
      desired: null,
      reason: "reconciliation-source-missing",
      status: "pending",
      attempts: 0,
      version: Date.now(),
      queuedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    cleanupQueued += 1;
  }

  return {
    today: rangeStart,
    startDate: rangeStart,
    endDate,
    horizonDays: dayCount,
    appointments: appointmentSnap.size,
    offWork: offWorkSnap.size,
    weeklyRuleDocuments: weeklySnap.size,
    weeklyRules: weeklyRules.length,
    duplicateWeeklyRules: weeklyDedupe.plan.deletionCount,
    queued: jobs.length,
    cleanupQueued
  };
}

function getWeeklyOffOccurrencesForDate(records, date, staffId) {
  return dedupeWeeklyOffRules(records, { asOfDate: date }).records
    .filter(rule => rule.staffId === staffId && weeklyRuleActiveOnDate(rule, date))
    .map(rule => ({
      id: `weekly_${rule.id}_${date}`,
      date,
      staffId,
      allDay: rule.allDay === true,
      start: rule.allDay === true ? null : Number(rule.start),
      end: rule.allDay === true ? null : Number(rule.end)
    }));
}

function buildDashMessageDoc({
  FieldValue,
  Timestamp,
  message,
  eventType,
  entityType,
  entityId,
  staffId,
  staffName,
  staffRecords,
  conflict = false
}) {
  const audienceStaffIds = staffRecords
    .filter(staff => staff.active !== false && staff.id && staff.id !== ANYONE_ID)
    .map(staff => staff.id);
  const anyoneRelated = staffId === ANYONE_ID;
  const titles = {
    dash_appointment_added: "Dash Booking appointment",
    dash_appointment_canceled: "Dash Booking canceled",
    dash_appointment_rescheduled: "Dash Booking rescheduled",
    dash_appointment_conflict: "Dash Booking conflict",
    dash_appointment_time_mismatch: "Dash Booking time mismatch"
  };
  return {
    recipientStaffId: "",
    recipientStaffName: "",
    visibleToManager: true,
    visibleToAllStaff: true,
    title: titles[eventType] || (conflict ? "Dash Booking conflict" : "Dash Booking appointment"),
    body: message,
    eventType,
    entityType,
    entityId,
    staffId: staffId || "",
    staffName: staffName || "",
    priority: "key",
    pushEligible: true,
    readBy: {},
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp?.fromDate
      ? Timestamp.fromDate(new Date(Date.now() + STAFF_MESSAGE_TTL_MS))
      : new Date(Date.now() + STAFF_MESSAGE_TTL_MS),
    source: "dash_booking",
    messageGroupId: `dash-booking-${entityId}`,
    audienceVersion: 2,
    audienceStaffIds,
    importantStaffIds: anyoneRelated
      ? audienceStaffIds
      : staffId && staffId !== ANYONE_ID ? [staffId] : [],
    managerPriority: "key",
    staffDefaultPriority: anyoneRelated ? "key" : "secondary",
    notificationLink: "https://rosesnails-calendar.web.app"
  };
}

function buildDashMonitorMessage(detail = {}, possibleDuplicateWarning = "") {
  const startMinutes = slotToMinutes(detail.start);
  const startText = Number.isFinite(startMinutes) ? minutesToTime(startMinutes) : "unknown time";
  return [
    "NEW DASH BOOKING APPOINTMENT",
    `${detail.client || "A client"} booked with ${detail.staffName || "an unrecognized technician"}.`,
    `${detail.date || "Unknown date"} at ${startText}.`,
    ...(detail.service ? [detail.service] : []),
    "",
    "Please check your time availability. If you have enough time, add this appointment to Calendar.",
    ...(possibleDuplicateWarning ? ["", possibleDuplicateWarning] : [])
  ].join("\n");
}

function buildDashMonitorOutcomeMessage(detail = {}, outcome = "conflict", reason = "") {
  const startMinutes = slotToMinutes(detail.start);
  const startText = Number.isFinite(startMinutes) ? minutesToTime(startMinutes) : "unknown time";
  const client = detail.client || "The client";
  const appointmentLine = `${detail.date || "Unknown date"} at ${startText}${detail.staffName ? ` with ${detail.staffName}` : ""}.`;

  if (outcome === "imported") {
    return [
      "DASH BOOKING APPOINTMENT ADDED",
      `${client} was added to Calendar.`,
      appointmentLine,
      "",
      "Tap this message to open the appointment."
    ].join("\n");
  }

  if (outcome === "duplicate") {
    return [
      "DASH BOOKING APPOINTMENT ALREADY IN CALENDAR",
      `${client} is already in Calendar.`,
      appointmentLine,
      "",
      "Tap this message to open the appointment."
    ].join("\n");
  }

  return [
    "DASH BOOKING — NO AVAILABLE TIME",
    `${client} was not added to Calendar.`,
    appointmentLine,
    "",
    (reason === "insufficient" ? "Not enough time for the selected duration." :
      DASH_AVAILABILITY_TEXT[reason === "off-work" ? "off" : reason === "appointment" ? "busy" : reason]) ||
      "There is no available time in Calendar for this appointment. The manager needs to contact the client and offer another time."
  ].join("\n");
}

function buildDashMonitorDetail(detail = {}, localStaff = null) {
  const localDuration = localStaff?.id && localStaff.id !== ANYONE_ID
    ? getBookingDurationDecision({
        selectedServices: detail.service ? [detail.service] : [],
        serviceDetails: detail.service || ""
      }, localStaff, null).duration
    : null;
  return {
    ...detail,
    dashOriginalDuration: Number(detail.dashOriginalDuration || detail.duration) || null,
    duration: Number.isInteger(localDuration) && localDuration > 0
      ? localDuration
      : detail.duration
  };
}

const DASH_AVAILABILITY_TEXT = {
  matched_existing: "Already in Calendar.",
  off: "Technician is off work at this time.",
  busy: "Technician is busy. Contact the client to offer another time or technician.",
  insufficient: "Possibly not enough time for the service.",
  canceled: "Canceled in Dash Booking.",
  rescheduled: "Rescheduled in Dash Booking.",
  unavailable: "Availability could not be verified."
};

function classifyDashMonitorAvailability(detail, localStaff, appointments, offWork) {
  const match = findDashCalendarMatch(detail, appointments, localStaff);
  if (match.appointment) return { status: "matched_existing", match };
  if (!localStaff?.id || localStaff.active === false ||
    !Number.isInteger(detail.start) || detail.start < 0 ||
    !Number.isInteger(detail.duration) || detail.duration < 1) return { status: "unavailable", match };
  const request = { ...detail, staffId: localStaff.id };
  const atStart = findDashRequestConflict({ detail: { ...request, duration: 1 }, offWork });
  if (atStart.conflict) return { status: "off", match };
  if (findDashRequestConflict({ detail: { ...request, duration: 1 }, appointments }).conflict) {
    return { status: "busy", match };
  }
  if (detail.start + detail.duration > 49 ||
    findDashRequestConflict({ detail: request, appointments, offWork }).conflict) {
    return { status: "insufficient", match };
  }
  return { status: match.confidence === "ambiguous" ? "unavailable" : "available", match };
}

async function checkDashMonitorAvailability(db, detail, localStaff, appointments = null) {
  if (!localStaff?.id) return classifyDashMonitorAvailability(detail, localStaff, appointments || [], []);
  const [byDate, offSnap, weeklySnap] = await Promise.all([
    appointments ? Promise.resolve(null) : db.collection("appointments").where("date", "==", detail.date).get(),
    db.collection("OffWork").where("date", "==", detail.date).get(),
    db.collection("WeeklyOff").where("staffId", "==", localStaff.id).get()
  ]);
  const manual = offSnap.docs.map(doc => ({ ...doc.data(), id: doc.id }));
  const exceptions = new Set(manual.filter(record =>
    record.staffId === localStaff.id && record.weeklyException === true
  ).map(record => record.weeklyId));
  const weekly = getWeeklyOffOccurrencesForDate(
    weeklySnap.docs.map(weeklyRuleFromSnapshot).filter(rule => !exceptions.has(rule.id)),
    detail.date, localStaff.id
  );
  return classifyDashMonitorAvailability(detail, localStaff,
    appointments || byDate.docs.map(doc => ({ ...doc.data(), id: doc.id })), manual.concat(weekly));
}

function buildDashMonitorMessageDoc({
  FieldValue,
  Timestamp,
  detail,
  localStaff,
  staffRecords,
  possibleDuplicateWarning = "",
  availability = { status: "unavailable" }
}) {
  const activeStaffIds = staffRecords
    .filter(staff => staff.active !== false && staff.id && staff.id !== ANYONE_ID)
    .map(staff => staff.id);
  const isAnyone = localStaff?.id === ANYONE_ID || /^anyone$/i.test(String(detail?.staffName || "").trim());
  const assignedStaffIds = localStaff?.id && localStaff.id !== ANYONE_ID ? [localStaff.id] : [];
  const audienceStaffIds = activeStaffIds;
  const importantStaffIds = isAnyone ? activeStaffIds : assignedStaffIds;
  const entityId = getDashRequestDocumentId(detail?.dashBookingId || "unknown");
  const status = availability.status;
  const canOpenDraft = status === "available" || status === "insufficient";
  const linked = availability.match?.appointment;
  const message = buildDashMonitorMessage(detail).replace(
    "\n\nPlease check your time availability. If you have enough time, add this appointment to Calendar.", ""
  );
  return {
    ...buildDashMessageDoc({
      FieldValue,
      Timestamp,
      message: [message, DASH_AVAILABILITY_TEXT[status], possibleDuplicateWarning].filter(Boolean).join("\n\n"),
      eventType: "dash_appointment_detected",
      entityType: linked ? "appointment" : "dashBooking",
      entityId: linked?.id || entityId,
      staffId: localStaff?.id || "",
      staffName: localStaff?.name || detail?.staffName || "",
      staffRecords,
      conflict: false
    }),
    title: "New Dash Booking appointment",
    visibleToAllStaff: true,
    audienceStaffIds,
    importantStaffIds,
    staffDefaultPriority: "secondary",
    dashImportReceiptId: canOpenDraft ? entityId : null,
    dashImportStatus: canOpenDraft ? "pending" : status,
    dashAddAvailability: status,
    dashPossibleDuplicate: Boolean(possibleDuplicateWarning)
  };
}

function buildDashActivityLogDoc({
  FieldValue,
  detail,
  eventType,
  entityType,
  entityId,
  staffId,
  message,
  actorLabel = "DashBooking",
  actorKey = "dash_booking",
  actionDate = dateKeyInTimeZone()
}) {
  return {
    createdAt: FieldValue.serverTimestamp(),
    logDate: actionDate,
    actorLabel: String(actorLabel || "DashBooking").trim() || "DashBooking",
    actorKey: String(actorKey || "dash_booking").trim() || "dash_booking",
    staffId: staffId || "",
    eventType,
    entityType,
    entityId,
    client: detail.client,
    hasPrivateContact: false,
    service: detail.service,
    details: message
  };
}

function buildDashEventDocumentId(item, appointmentId) {
  const suffix = String(item?.notificationKey || "event").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24);
  return `dash_${appointmentId}_${suffix || "event"}`;
}

async function findExistingDashAppointment(db, dashBookingId) {
  const deterministicId = getDashRequestDocumentId(dashBookingId);
  const deterministicRef = db.collection("appointments").doc(deterministicId);
  const deterministicSnap = await deterministicRef.get();
  if (deterministicSnap.exists) {
    return { ref: deterministicRef, id: deterministicId, data: deterministicSnap.data() || {} };
  }
  const snapshot = await db.collection("appointments")
    .where("dashBookingId", "==", String(dashBookingId || ""))
    .limit(2)
    .get();
  if (snapshot.size !== 1) {
    return { ref: null, id: "", data: null, ambiguous: snapshot.size > 1 };
  }
  const document = snapshot.docs[0];
  return { ref: document.ref, id: document.id, data: document.data() || {} };
}

async function recordDashEventProblem({
  db,
  FieldValue,
  Timestamp,
  item,
  detail,
  staffRecords,
  status,
  reason,
  appointmentId = "",
  staffId = ""
}) {
  const entityId = appointmentId || getDashRequestDocumentId(detail.dashBookingId);
  const eventDocumentId = buildDashEventDocumentId(item, entityId);
  const eventType = "dash_appointment_conflict";
  const message = [
    "DASH BOOKING CONFLICT",
    `${detail.client || "A client"}'s Dash appointment could not be updated automatically.`,
    `${detail.date || "Unknown date"}${detail.staffName ? ` · ${detail.staffName}` : ""}`,
    "",
    `Reason: ${reason}. Please resolve this appointment manually.`
  ].join("\n");
  const localStaff = staffRecords.find(staff => staff.id === staffId) || null;
  const batch = db.batch();
  batch.set(db.collection(DASH_RECEIPT_COLLECTION).doc(item.notificationKey), {
    notificationKey: item.notificationKey,
    dashBookingId: detail.dashBookingId,
    status,
    conflictReason: reason,
    appointmentId,
    processedAt: FieldValue.serverTimestamp()
  }, { merge: true });
  batch.set(db.collection("staffMessages").doc(eventDocumentId), buildDashMessageDoc({
    FieldValue,
    Timestamp,
    message,
    eventType,
    entityType: "dashBooking",
    entityId,
    staffId,
    staffName: localStaff?.name || detail.staffName || "",
    staffRecords,
    conflict: true
  }));
  batch.set(db.collection("activityLog").doc(eventDocumentId), buildDashActivityLogDoc({
    FieldValue,
    detail,
    eventType,
    entityType: "dashBooking",
    entityId,
    staffId,
    message
  }));
  await batch.commit();
  return { status, appointmentId: appointmentId || null, reason };
}

async function cancelDashAppointment({ db, FieldValue, Timestamp, item, staffRecords }) {
  const detail = item.detail;
  if (!detail?.dashBookingId) return { status: "parse_error" };
  const existing = await findExistingDashAppointment(db, detail.dashBookingId);
  if (!existing.ref) {
    return recordDashEventProblem({
      db,
      FieldValue,
      Timestamp,
      item,
      detail,
      staffRecords,
      status: "conflict",
      reason: existing.ambiguous ? "multiple Rose appointments share this Dash ID" : "matching Rose appointment was not found"
    });
  }

  const eventDocumentId = buildDashEventDocumentId(item, existing.id);
  return db.runTransaction(async transaction => {
    const appointmentSnap = await transaction.get(existing.ref);
    if (!appointmentSnap.exists) return { status: "duplicate", appointmentId: existing.id };
    const appointment = { id: existing.id, ...appointmentSnap.data() };
    const scheduleRef = db.collection(APPOINTMENT_SCHEDULE_COLLECTION)
      .doc(getScheduleId(appointment.date, appointment.staffId));
    const privateRef = db.collection("appointmentPrivate").doc(existing.id);
    const [scheduleSnap, privateSnap] = await Promise.all([
      transaction.get(scheduleRef),
      transaction.get(privateRef)
    ]);
    const releasedSlots = scheduleSnap.exists
      ? releaseAppointmentFromSlots(scheduleSnap.data()?.slots, appointment, existing.id)
      : null;
    const detailWithStaff = {
      ...detail,
      date: appointment.date,
      start: appointment.start,
      duration: appointment.duration,
      client: appointment.client || detail.client,
      service: appointment.note || detail.service,
      staffId: appointment.staffId,
      staffName: detail.staffName || staffRecords.find(staff => staff.id === appointment.staffId)?.name || "technician"
    };
    const message = buildDashStaffMessage(detailWithStaff, { eventType: "dash_appointment_canceled" });

    if (releasedSlots) {
      transaction.set(scheduleRef, {
        schemaVersion: 1,
        date: appointment.date,
        staffId: appointment.staffId,
        slots: releasedSlots,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
    const updatedAppointment = {
      ...appointment,
      canceled: true,
      cancelComment: detail.cancellationReason
        ? `Dash Booking: ${detail.cancellationReason}`
        : "Canceled by client in Dash Booking",
      lastEditedBy: "DashBooking",
      lastAction: "dash_appointment_canceled",
      lastMutationMode: "dash_import",
      revision: Number(appointment.revision || 0) + 1,
      updatedAt: FieldValue.serverTimestamp(),
      lastActionAt: FieldValue.serverTimestamp(),
      dashObservedAt: FieldValue.serverTimestamp()
    };
    transaction.set(existing.ref, updatedAppointment, { merge: true });
    const clientIdentity = privateSnap.exists
      ? identityFromPrivateData(privateSnap.data() || {})
      : null;
    if (clientIdentity) {
      writeClientAppointmentRecords(transaction, {
        db,
        FieldValue,
        appointmentId: existing.id,
        appointment: updatedAppointment,
        identity: clientIdentity
      });
    }
    transaction.set(db.collection(DASH_RECEIPT_COLLECTION).doc(item.notificationKey), {
      notificationKey: item.notificationKey,
      dashBookingId: detail.dashBookingId,
      status: "canceled",
      appointmentId: existing.id,
      processedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(db.collection(DASH_RECEIPT_COLLECTION).doc(getDashRequestDocumentId(detail.dashBookingId)), {
      latestStatus: "canceled",
      latestNotificationKey: item.notificationKey,
      appointmentId: existing.id,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(db.collection("staffMessages").doc(eventDocumentId), buildDashMessageDoc({
      FieldValue,
      Timestamp,
      message,
      eventType: "dash_appointment_canceled",
      entityType: "appointment",
      entityId: existing.id,
      staffId: appointment.staffId,
      staffName: detailWithStaff.staffName,
      staffRecords
    }));
    transaction.set(db.collection("activityLog").doc(eventDocumentId), buildDashActivityLogDoc({
      FieldValue,
      detail: detailWithStaff,
      eventType: "dash_appointment_canceled",
      entityType: "appointment",
      entityId: existing.id,
      staffId: appointment.staffId,
      message
    }));
    return { status: "canceled", appointmentId: existing.id };
  });
}

async function rescheduleDashAppointment({ db, FieldValue, Timestamp, item, staffRecords, mappings }) {
  const detail = item.detail;
  if (!detail?.dashBookingId) return { status: "parse_error" };
  const existing = await findExistingDashAppointment(db, detail.dashBookingId);
  if (!existing.ref) {
    return recordDashEventProblem({
      db,
      FieldValue,
      Timestamp,
      item,
      detail,
      staffRecords,
      status: "conflict",
      reason: existing.ambiguous ? "multiple Rose appointments share this Dash ID" : "matching Rose appointment was not found"
    });
  }
  const localStaff = resolveLocalStaffForDashName(staffRecords, detail.staffName, mappings);
  if (!localStaff) {
    return recordDashEventProblem({
      db,
      FieldValue,
      Timestamp,
      item,
      detail,
      staffRecords,
      status: "conflict",
      reason: "Dash technician is not mapped",
      appointmentId: existing.id
    });
  }

  const eventDocumentId = buildDashEventDocumentId(item, existing.id);
  return db.runTransaction(async transaction => {
    const appointmentSnap = await transaction.get(existing.ref);
    if (!appointmentSnap.exists) return { status: "duplicate", appointmentId: existing.id };
    const appointment = { id: existing.id, ...appointmentSnap.data() };
    const privateSnap = await transaction.get(db.collection("appointmentPrivate").doc(existing.id));
    const detailWithStaff = { ...detail, staffId: localStaff.id };
    const [appointmentsSnap, offWorkSnap, weeklyOffSnap] = await Promise.all([
      transaction.get(db.collection("appointments").where("date", "==", detail.date)),
      transaction.get(db.collection("OffWork").where("date", "==", detail.date)),
      transaction.get(db.collection("WeeklyOff").where("staffId", "==", localStaff.id))
    ]);
    const appointments = appointmentsSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
    const manualOffWork = offWorkSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
    const weeklyOffRecords = weeklyOffSnap.docs.map(weeklyRuleFromSnapshot);
    const weeklyExceptions = new Set(manualOffWork
      .filter(record => record.weeklyException === true && record.weeklyId)
      .map(record => record.weeklyId));
    const weeklyOccurrences = getWeeklyOffOccurrencesForDate(
      weeklyOffRecords.filter(rule => !weeklyExceptions.has(rule.id)),
      detail.date,
      localStaff.id
    );
    const conflict = findDashRequestConflict({
      detail: detailWithStaff,
      appointments,
      offWork: manualOffWork.concat(weeklyOccurrences)
    });
    if (conflict.conflict) {
      const message = buildDashStaffMessage(detailWithStaff, { conflict });
      transaction.set(db.collection(DASH_RECEIPT_COLLECTION).doc(item.notificationKey), {
        notificationKey: item.notificationKey,
        dashBookingId: detail.dashBookingId,
        status: "conflict",
        conflictReason: conflict.reason,
        appointmentId: existing.id,
        processedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.set(db.collection("staffMessages").doc(eventDocumentId), buildDashMessageDoc({
        FieldValue,
        Timestamp,
        message,
        eventType: "dash_appointment_conflict",
        entityType: "appointment",
        entityId: existing.id,
        staffId: localStaff.id,
        staffName: localStaff.name || detail.staffName,
        staffRecords,
        conflict: true
      }));
      transaction.set(db.collection("activityLog").doc(eventDocumentId), buildDashActivityLogDoc({
        FieldValue,
        detail: detailWithStaff,
        eventType: "dash_appointment_conflict",
        entityType: "appointment",
        entityId: existing.id,
        staffId: localStaff.id,
        message
      }));
      return { status: "conflict", appointmentId: existing.id, reason: conflict.reason };
    }

    const oldScheduleRef = db.collection(APPOINTMENT_SCHEDULE_COLLECTION)
      .doc(getScheduleId(appointment.date, appointment.staffId));
    const newScheduleRef = db.collection(APPOINTMENT_SCHEDULE_COLLECTION)
      .doc(getScheduleId(detail.date, localStaff.id));
    const sameSchedule = oldScheduleRef.path === newScheduleRef.path;
    const oldScheduleSnap = await transaction.get(oldScheduleRef);
    const newScheduleSnap = sameSchedule ? oldScheduleSnap : await transaction.get(newScheduleRef);
    const oldSlots = releaseAppointmentFromSlots(oldScheduleSnap.data()?.slots, appointment, existing.id);
    const newBaseSlots = sameSchedule
      ? oldSlots
      : releaseAppointmentFromSlots(
          newScheduleSnap.exists
            ? newScheduleSnap.data()?.slots
            : buildScheduleSlots(appointments, { date: detail.date, staffId: localStaff.id, anyoneId: ANYONE_ID }),
          appointment,
          existing.id
        );
    const updatedAppointment = buildDashAppointment(detailWithStaff, localStaff);
    let newSlots;
    try {
      newSlots = reserveAppointmentSlots(newBaseSlots, updatedAppointment, existing.id);
    } catch (_error) {
      const message = buildDashStaffMessage(detailWithStaff, { conflict: { conflict: true, reason: "appointment" } });
      transaction.set(db.collection(DASH_RECEIPT_COLLECTION).doc(item.notificationKey), {
        notificationKey: item.notificationKey,
        dashBookingId: detail.dashBookingId,
        status: "conflict",
        conflictReason: "schedule",
        appointmentId: existing.id,
        processedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.set(db.collection("staffMessages").doc(eventDocumentId), buildDashMessageDoc({
        FieldValue,
        Timestamp,
        message,
        eventType: "dash_appointment_conflict",
        entityType: "appointment",
        entityId: existing.id,
        staffId: localStaff.id,
        staffName: localStaff.name || detail.staffName,
        staffRecords,
        conflict: true
      }));
      transaction.set(db.collection("activityLog").doc(eventDocumentId), buildDashActivityLogDoc({
        FieldValue,
        detail: detailWithStaff,
        eventType: "dash_appointment_conflict",
        entityType: "appointment",
        entityId: existing.id,
        staffId: localStaff.id,
        message
      }));
      return { status: "conflict", appointmentId: existing.id, reason: "schedule" };
    }

    if (!sameSchedule && oldScheduleSnap.exists) {
      transaction.set(oldScheduleRef, {
        schemaVersion: 1,
        date: appointment.date,
        staffId: appointment.staffId,
        slots: oldSlots,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
    transaction.set(newScheduleRef, {
      schemaVersion: 1,
      date: detail.date,
      staffId: localStaff.id,
      slots: newSlots,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });

    const previous = {
      date: appointment.date,
      time: appointment.start === undefined ? "" : minutesToTime(8 * 60 + Number(appointment.start) * 15),
      staffName: staffRecords.find(staff => staff.id === appointment.staffId)?.name || appointment.dashStaffName || ""
    };
    const message = buildDashStaffMessage(detailWithStaff, {
      eventType: "dash_appointment_rescheduled",
      previous
    });
    const persistedAppointment = {
      ...updatedAppointment,
      canceled: false,
      cancelComment: null,
      lastAction: "dash_appointment_rescheduled",
      revision: Number(appointment.revision || 0) + 1,
      updatedAt: FieldValue.serverTimestamp(),
      lastActionAt: FieldValue.serverTimestamp(),
      dashObservedAt: FieldValue.serverTimestamp()
    };
    transaction.set(existing.ref, persistedAppointment, { merge: true });
    const clientIdentity = privateSnap.exists
      ? identityFromPrivateData(privateSnap.data() || {})
      : null;
    if (clientIdentity) {
      writeClientAppointmentRecords(transaction, {
        db,
        FieldValue,
        appointmentId: existing.id,
        appointment: persistedAppointment,
        identity: clientIdentity
      });
    }
    transaction.set(db.collection(DASH_RECEIPT_COLLECTION).doc(item.notificationKey), {
      notificationKey: item.notificationKey,
      dashBookingId: detail.dashBookingId,
      status: "rescheduled",
      appointmentId: existing.id,
      processedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(db.collection(DASH_RECEIPT_COLLECTION).doc(getDashRequestDocumentId(detail.dashBookingId)), {
      latestStatus: "rescheduled",
      latestNotificationKey: item.notificationKey,
      appointmentId: existing.id,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(db.collection("staffMessages").doc(eventDocumentId), buildDashMessageDoc({
      FieldValue,
      Timestamp,
      message,
      eventType: "dash_appointment_rescheduled",
      entityType: "appointment",
      entityId: existing.id,
      staffId: localStaff.id,
      staffName: localStaff.name || detail.staffName,
      staffRecords
    }));
    transaction.set(db.collection("activityLog").doc(eventDocumentId), buildDashActivityLogDoc({
      FieldValue,
      detail: detailWithStaff,
      eventType: "dash_appointment_rescheduled",
      entityType: "appointment",
      entityId: existing.id,
      staffId: localStaff.id,
      message
    }));
    return { status: "rescheduled", appointmentId: existing.id };
  });
}

async function importDashAppointment({
  db,
  FieldValue,
  Timestamp,
  item,
  staffRecords,
  mappings,
  allowConflictRetry = false,
  localStaffOverride = null,
  requestedByLabel = "DashBooking",
  requestedByKey = "dash_booking"
}) {
  const detail = item.detail;
  const notificationRef = db.collection(DASH_RECEIPT_COLLECTION).doc(item.notificationKey);
  if (!detail) {
    await notificationRef.set({
      notificationKey: item.notificationKey,
      status: "parse_error",
      processedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return { status: "parse_error" };
  }

  const localStaff = localStaffOverride ||
    resolveLocalStaffForDashName(staffRecords, detail.staffName, mappings);
  const appointmentId = getDashRequestDocumentId(detail.dashBookingId);
  const receiptRef = db.collection(DASH_RECEIPT_COLLECTION).doc(appointmentId);
  const appointmentRef = db.collection("appointments").doc(appointmentId);
  const staffMessageRef = db.collection("staffMessages").doc(`dash_${appointmentId}`);
  const activityLogRef = db.collection("activityLog").doc(`dash_${appointmentId}`);

  if (!localStaff) {
    await receiptRef.set({
      dashBookingId: detail.dashBookingId,
      notificationKey: item.notificationKey,
      status: "unmapped_staff",
      dashStaffName: detail.staffName,
      processedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    await notificationRef.set({
      dashBookingId: detail.dashBookingId,
      status: "unmapped_staff",
      canonicalReceiptId: appointmentId,
      processedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return { status: "unmapped_staff" };
  }

  return db.runTransaction(async transaction => {
    const [existingReceipt, existingAppointment] = await Promise.all([
      transaction.get(receiptRef),
      transaction.get(appointmentRef)
    ]);
    const existingStatus = String(existingReceipt.data()?.status || "");
    const canRetryConflict = canRetryDashImportReceipt(existingStatus, allowConflictRetry);
    if (allowConflictRetry && ["canceled", "rescheduled"].includes(existingStatus)) {
      return { status: existingStatus };
    }
    if (
      (existingReceipt.exists && isTerminalIncomingStatus(existingStatus) && !canRetryConflict) ||
      existingAppointment.exists
    ) {
      transaction.set(notificationRef, {
        dashBookingId: detail.dashBookingId,
        status: "duplicate",
        canonicalReceiptId: appointmentId,
        processedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      return { status: "duplicate", appointmentId };
    }

    const detailWithStaff = { ...detail, staffId: localStaff.id };
    const [appointmentsSnap, offWorkSnap, weeklyOffSnap] = await Promise.all([
      transaction.get(db.collection("appointments").where("date", "==", detail.date)),
      transaction.get(db.collection("OffWork").where("date", "==", detail.date)),
      transaction.get(db.collection("WeeklyOff").where("staffId", "==", localStaff.id))
    ]);
    const appointments = appointmentsSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
    const manualOffWork = offWorkSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }));
    const weeklyOffRecords = weeklyOffSnap.docs.map(weeklyRuleFromSnapshot);
    if (allowConflictRetry) {
      const match = findDashCalendarMatch(detailWithStaff, appointments, localStaff);
      if (match.appointment) return { status: "duplicate", appointmentId: match.appointment.id };
    }
    const weeklyExceptions = new Set(manualOffWork
      .filter(record => record.weeklyException === true && record.weeklyId)
      .map(record => record.weeklyId));
    const weeklyOccurrences = getWeeklyOffOccurrencesForDate(
      weeklyOffRecords.filter(rule => !weeklyExceptions.has(rule.id)),
      detail.date,
      localStaff.id
    );
    const offWork = manualOffWork.concat(weeklyOccurrences);
    const placement = classifyDashMonitorAvailability(detailWithStaff, localStaff, appointments, offWork);
    const conflict = findDashRequestConflict({ detail: detailWithStaff, appointments, offWork });
    const userConflictReason = {
      off: "off-work", busy: "appointment", insufficient: "insufficient"
    }[placement.status];
    if (allowConflictRetry && userConflictReason) {
      conflict.conflict = true;
      conflict.reason = userConflictReason;
    }
    const message = allowConflictRetry && conflict.conflict
      ? buildDashMonitorOutcomeMessage(detailWithStaff, "conflict", conflict.reason)
      : buildDashStaffMessage(detailWithStaff, { conflict });

    if (conflict.conflict) {
      transaction.set(receiptRef, {
        dashBookingId: detail.dashBookingId,
        notificationKey: item.notificationKey,
        status: "conflict",
        conflictReason: conflict.reason,
        staffId: localStaff.id,
        detail,
        monitorOnly: true,
        processedAt: FieldValue.serverTimestamp()
      });
      transaction.set(notificationRef, {
        dashBookingId: detail.dashBookingId,
        status: "conflict",
        canonicalReceiptId: appointmentId,
        processedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.set(staffMessageRef, buildDashMessageDoc({
        FieldValue,
        Timestamp,
        message,
        eventType: "dash_appointment_conflict",
        entityType: "dashBooking",
        entityId: appointmentId,
        staffId: localStaff.id,
        staffName: localStaff.name || detail.staffName,
        staffRecords,
        conflict: true
      }));
      transaction.set(activityLogRef, buildDashActivityLogDoc({
        FieldValue,
        detail: detailWithStaff,
        eventType: "dash_appointment_conflict",
        entityType: "dashBooking",
        entityId: appointmentId,
        staffId: localStaff.id,
        message
      }));
      return { status: "conflict", appointmentId, reason: conflict.reason };
    }

    const scheduleRef = db.collection(APPOINTMENT_SCHEDULE_COLLECTION)
      .doc(getScheduleId(detail.date, localStaff.id));
    const scheduleSnap = await transaction.get(scheduleRef);
    const clientIdentity = detail.dashClientId
      ? await planExternalClientIdentityInTransaction({
          transaction,
          db,
          FieldValue,
          provider: "dash_booking",
          externalId: detail.dashClientId,
          clientName: detail.client
        })
      : null;
    const effectiveActorLabel = String(requestedByLabel || "DashBooking").trim() || "DashBooking";
    const effectiveActorKey = String(requestedByKey || "dash_booking").trim() || "dash_booking";
    const dashAppointment = {
      ...buildDashAppointment(detailWithStaff, localStaff),
      lastEditedBy: effectiveActorLabel
    };
    const slots = scheduleSnap.exists
      ? cloneSlots(scheduleSnap.data()?.slots)
      : buildScheduleSlots(appointments, { date: detail.date, staffId: localStaff.id, anyoneId: ANYONE_ID });
    let reservedSlots;
    try {
      reservedSlots = reserveAppointmentSlots(slots, dashAppointment, appointmentId);
    } catch (error) {
      transaction.set(receiptRef, {
        dashBookingId: detail.dashBookingId,
        notificationKey: item.notificationKey,
        status: "conflict",
        conflictReason: "schedule",
        staffId: localStaff.id,
        detail,
        monitorOnly: true,
        processedAt: FieldValue.serverTimestamp()
      });
      transaction.set(staffMessageRef, buildDashMessageDoc({
        FieldValue,
        Timestamp,
        message: buildDashStaffMessage(detailWithStaff, { conflict: { conflict: true, reason: "appointment" } }),
        eventType: "dash_appointment_conflict",
        entityType: "dashBooking",
        entityId: appointmentId,
        staffId: localStaff.id,
        staffName: localStaff.name || detail.staffName,
        staffRecords,
        conflict: true
      }));
      transaction.set(activityLogRef, buildDashActivityLogDoc({
        FieldValue,
        detail: detailWithStaff,
        eventType: "dash_appointment_conflict",
        entityType: "dashBooking",
        entityId: appointmentId,
        staffId: localStaff.id,
        message: buildDashStaffMessage(detailWithStaff, { conflict: { conflict: true, reason: "appointment" } })
      }));
      return { status: "conflict", appointmentId, reason: "schedule" };
    }

    transaction.set(scheduleRef, {
      schemaVersion: 1,
      date: detail.date,
      staffId: localStaff.id,
      slots: reservedSlots,
      updatedAt: FieldValue.serverTimestamp()
    });
    transaction.set(appointmentRef, {
      ...dashAppointment,
      createdAt: FieldValue.serverTimestamp(),
      dashObservedAt: FieldValue.serverTimestamp(),
      lastActionAt: FieldValue.serverTimestamp()
    });
    if (clientIdentity) {
      applyClientIdentityPlan(transaction, clientIdentity, FieldValue);
      writeClientAppointmentRecords(transaction, {
        db,
        FieldValue,
        appointmentId,
        appointment: dashAppointment,
        identity: clientIdentity
      });
    }
    transaction.set(receiptRef, {
      dashBookingId: detail.dashBookingId,
      notificationKey: item.notificationKey,
      status: "imported",
      appointmentId,
      staffId: localStaff.id,
      processedAt: FieldValue.serverTimestamp()
    });
    transaction.set(notificationRef, {
      dashBookingId: detail.dashBookingId,
      status: "imported",
      appointmentId,
      canonicalReceiptId: appointmentId,
      processedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(staffMessageRef, buildDashMessageDoc({
      FieldValue,
      Timestamp,
      message,
      eventType: "dash_appointment_added",
      entityType: "appointment",
      entityId: appointmentId,
      staffId: localStaff.id,
      staffName: localStaff.name || detail.staffName,
      staffRecords,
      conflict: false
    }));
    transaction.set(activityLogRef, buildDashActivityLogDoc({
      FieldValue,
      detail: detailWithStaff,
      eventType: "dash_appointment_added",
      entityType: "appointment",
      entityId: appointmentId,
      staffId: localStaff.id,
      message,
      actorLabel: effectiveActorLabel,
      actorKey: effectiveActorKey
    }));
    return { status: "imported", appointmentId };
  });
}

async function processDashIncoming({ db, FieldValue, Timestamp, client, mappings }) {
  const receiptSnap = await db.collection(DASH_RECEIPT_COLLECTION)
    .orderBy("processedAt", "desc")
    .limit(300)
    .get();
  const knownNotificationKeys = new Set();
  receiptSnap.docs.forEach(docSnap => {
    const data = docSnap.data() || {};
    if (!isTerminalIncomingStatus(data.status)) return;
    knownNotificationKeys.add(docSnap.id);
    const notificationKey = String(data.notificationKey || "");
    if (notificationKey) knownNotificationKeys.add(notificationKey);
  });
  const items = await client.readDashEvents({ knownNotificationKeys, limit: 50 });
  const staffSnap = await db.collection("staff").get();
  const staffRecords = [
    { id: ANYONE_ID, name: "Anyone", active: true },
    ...staffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }))
  ];
  const report = {
    scanned: items.length,
    imported: 0,
    canceled: 0,
    rescheduled: 0,
    conflict: 0,
    duplicate: 0,
    unmapped: 0,
    parseError: 0
  };
  for (const item of items) {
    const result = item.kind === "canceled"
      ? await cancelDashAppointment({ db, FieldValue, Timestamp, item, staffRecords })
      : item.kind === "rescheduled"
        ? await rescheduleDashAppointment({ db, FieldValue, Timestamp, item, staffRecords, mappings })
        : await importDashAppointment({
            db,
            FieldValue,
            Timestamp,
            item,
            staffRecords,
            mappings
          });
    if (result.status === "imported") report.imported += 1;
    else if (result.status === "canceled") report.canceled += 1;
    else if (result.status === "rescheduled") report.rescheduled += 1;
    else if (result.status === "conflict") report.conflict += 1;
    else if (result.status === "duplicate") report.duplicate += 1;
    else if (result.status === "unmapped_staff") report.unmapped += 1;
    else report.parseError += 1;
  }
  return report;
}

async function processDashMonitorAlerts({ db, FieldValue, Timestamp, client, mappings }) {
  const today = dateKeyInTimeZone();
  const receiptSnap = await db.collection(DASH_RECEIPT_COLLECTION)
    .orderBy("processedAt", "desc")
    .limit(300)
    .get();
  const knownNotificationKeys = new Set();
  receiptSnap.docs.forEach(docSnap => {
    const data = docSnap.data() || {};
    if (!isTerminalIncomingStatus(data.status)) return;
    knownNotificationKeys.add(docSnap.id);
    const notificationKey = String(data.notificationKey || "");
    if (notificationKey) knownNotificationKeys.add(notificationKey);
  });
  const items = (await client.readDashEvents({ knownNotificationKeys, limit: 50, minDate: today }))
    .filter(item => !item?.detail?.date || item.detail.date >= today);
  const duplicateDateRange = getDuplicateBookingDateRange(
    items.map(item => item?.detail?.date)
  );
  const [staffSnap, duplicateAppointmentSnap] = await Promise.all([
    db.collection("staff").get(),
    duplicateDateRange
      ? db.collection("appointments")
          .where("date", ">=", duplicateDateRange.startDate < today ? today : duplicateDateRange.startDate)
          .where("date", "<=", duplicateDateRange.endDate)
          .get()
      : Promise.resolve({ docs: [] })
  ]);
  const staffRecords = [
    { id: ANYONE_ID, name: "Anyone", active: true },
    ...staffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }))
  ];
  const duplicateBookingCandidates = [
    ...duplicateAppointmentSnap.docs.map(docSnap => appointmentToDuplicateCandidate({
      ...docSnap.data(),
      id: docSnap.id
    })),
    ...receiptSnap.docs.filter(docSnap => docSnap.data()?.detail?.date >= today).map(docSnap => dashReceiptToDuplicateCandidate({
      ...docSnap.data(),
      id: docSnap.id
    }))
  ];
  const report = { scanned: items.length, alerted: 0, ignored: 0, parseError: 0 };

  for (const item of items) {
    const notificationRef = db.collection(DASH_RECEIPT_COLLECTION).doc(item.notificationKey);
    const detail = item.detail || null;
    if (!detail?.dashBookingId) {
      await notificationRef.set({
        notificationKey: item.notificationKey,
        status: "parse_error",
        monitorOnly: true,
        processedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      report.parseError += 1;
      continue;
    }
    if (item.kind !== "created") {
      const isChange = ["canceled", "rescheduled"].includes(item.kind);
      const batch = db.batch();
      batch.set(notificationRef, {
        notificationKey: item.notificationKey,
        dashBookingId: detail.dashBookingId,
        status: isChange ? item.kind : "monitor_ignored",
        monitorOnly: true,
        processedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      if (isChange) {
        const localStaff = resolveLocalStaffForDashName(staffRecords, detail.staffName, mappings);
        const receiptId = getDashRequestDocumentId(detail.dashBookingId);
        const eventType = `dash_appointment_${item.kind}`;
        const when = `${detail.date} at ${minutesToTime(slotToMinutes(detail.start))}`;
        const body = item.kind === "canceled"
          ? `Canceled in Dash Booking: ${detail.client} with ${detail.staffName}, ${when}.`
          : `Rescheduled in Dash Booking: ${detail.client} with ${detail.staffName}. New time: ${when}.`;
        batch.set(db.collection("staffMessages").doc(`dash_change_${item.notificationKey}`), buildDashMessageDoc({
          FieldValue, Timestamp, message: body, eventType, entityType: "dashBooking",
          entityId: receiptId, staffId: localStaff?.id, staffName: detail.staffName, staffRecords
        }));
        // Keep stale add links from adding the old date. No calendar appointment is auto-moved.
        batch.set(db.collection(DASH_RECEIPT_COLLECTION).doc(receiptId), {
          dashBookingId: detail.dashBookingId, status: item.kind, monitorOnly: true,
          processedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        for (const prefix of ["dash_monitor_", "dash_calendar_"]) {
          const ref = db.collection("staffMessages").doc(prefix + receiptId);
          if ((await ref.get()).exists) batch.update(ref, {
            dashImportReceiptId: null, dashImportStatus: item.kind, dashAddAvailability: item.kind
          });
        }
        report.alerted += 1;
      } else {
        report.ignored += 1;
      }
      await batch.commit();
      continue;
    }

    const entityId = getDashRequestDocumentId(detail.dashBookingId);
    const canonicalRef = db.collection(DASH_RECEIPT_COLLECTION).doc(entityId);
    const ignoreReason = getDashMonitorIgnoreReason(detail);
    if (ignoreReason) {
      const batch = db.batch();
      const ignoredReceipt = {
        dashBookingId: detail.dashBookingId,
        notificationKey: item.notificationKey,
        status: "monitor_ignored",
        reason: ignoreReason,
        monitorOnly: true,
        processedAt: FieldValue.serverTimestamp()
      };
      batch.set(notificationRef, {
        ...ignoredReceipt,
        canonicalReceiptId: entityId
      }, { merge: true });
      batch.set(canonicalRef, ignoredReceipt, { merge: true });
      await batch.commit();
      report.ignored += 1;
      continue;
    }
    const canonicalSnap = await canonicalRef.get();
    if (canonicalSnap.exists && isTerminalReceiptForDashBooking(canonicalSnap.data(), detail.dashBookingId)) {
      await notificationRef.set({
        notificationKey: item.notificationKey,
        dashBookingId: detail.dashBookingId,
        canonicalReceiptId: entityId,
        status: "monitor_ignored",
        reason: "known_dash_booking",
        monitorOnly: true,
        processedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      report.ignored += 1;
      continue;
    }

    const localStaff = resolveLocalStaffForDashName(staffRecords, detail.staffName, mappings);
    const monitoredDetail = buildDashMonitorDetail(detail, localStaff);
    const possibleDuplicateWarning = buildPossibleDuplicateBookingWarning(
      findPossibleDuplicateBookings({
        id: entityId,
        dashBookingId: detail.dashBookingId,
        source: "dash_booking",
        client: detail.client,
        date: detail.date,
        start: detail.start,
        service: detail.service
      }, duplicateBookingCandidates)
    );
    const messageRef = db.collection("staffMessages").doc(`dash_monitor_${entityId}`);
    const availability = await checkDashMonitorAvailability(db, monitoredDetail, localStaff);
    const batch = db.batch();
    batch.set(notificationRef, {
      notificationKey: item.notificationKey,
      dashBookingId: detail.dashBookingId,
      status: "alerted",
      monitorOnly: true,
      localStaffId: localStaff?.id || "",
      detail: monitoredDetail,
      processedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    batch.set(canonicalRef, {
      dashBookingId: detail.dashBookingId,
      notificationKey: item.notificationKey,
      status: "alerted",
      monitorOnly: true,
      localStaffId: localStaff?.id || "",
      detail: monitoredDetail,
      processedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    batch.set(messageRef, buildDashMonitorMessageDoc({
      FieldValue,
      Timestamp,
      detail: monitoredDetail,
      localStaff,
      staffRecords,
      possibleDuplicateWarning,
      availability
    }));
    await batch.commit();
    duplicateBookingCandidates.push(dashReceiptToDuplicateCandidate({
      id: entityId,
      dashBookingId: detail.dashBookingId,
      status: "alerted",
      detail: monitoredDetail
    }));
    report.alerted += 1;
  }
  return report;
}

function normalizeDashMatchText(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLocaleLowerCase("en-CA")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function findDashCalendarMatch(detail, appointments, localStaff) {
  const dashId = String(detail?.dashBookingId || "").trim();
  const byDashId = appointments.filter(appointment =>
    dashId && appointment.canceled !== true && appointment.noShow !== true &&
    String(appointment.dashBookingId || "").trim() === dashId
  );
  if (byDashId.length === 1) return { appointment: byDashId[0], confidence: "dash_id" };

  const client = normalizeDashMatchText(detail?.client);
  const service = normalizeDashMatchText(detail?.service);
  const staffId = String(localStaff?.id || "");
  const exactPlacement = appointments.filter(appointment =>
    appointment.canceled !== true &&
    appointment.noShow !== true &&
    String(appointment.date || "") === String(detail?.date || "") &&
    Number(appointment.start) === Number(detail?.start) &&
    (!staffId || staffId === ANYONE_ID || String(appointment.staffId || "") === staffId)
  );
  const strong = exactPlacement.filter(appointment => {
    const appointmentClient = normalizeDashMatchText(appointment.client);
    const appointmentService = normalizeDashMatchText(appointment.note);
    const sameClient = client && appointmentClient && (client === appointmentClient || client.includes(appointmentClient) || appointmentClient.includes(client));
    const sameService = service && appointmentService &&
      (service === appointmentService || (Math.min(service.length, appointmentService.length) >= 8 &&
        (service.includes(appointmentService) || appointmentService.includes(service))));
    return sameClient && sameService;
  });
  return strong.length === 1
    ? { appointment: strong[0], confidence: "placement_client_service" }
    : { appointment: null, confidence: strong.length > 1 ? "ambiguous" : "none" };
}

async function processDashCalendarMonitorAlerts({
  db,
  FieldValue,
  Timestamp,
  client,
  mappings,
  startDate = dateKeyInTimeZone(),
  horizonDays = 1
}) {
  const today = dateKeyInTimeZone();
  const range = getReconciliationRange(startDate < today ? today : startDate, horizonDays);
  const duplicateDateRange = getDuplicateBookingDateRange([range.startDate, range.endDate]);
  const minDate = duplicateDateRange.startDate < today ? today : duplicateDateRange.startDate;
  const [observed, staffSnap, appointmentSnap, receiptSnap] = await Promise.all([
    client.readMonitorCalendarRange({
      startDate: range.startDate,
      endDate: range.endDate,
      skipKnownBookingIds: async ids => {
        const refs = ids.map(id => db.collection(DASH_RECEIPT_COLLECTION).doc(getDashRequestDocumentId(id)));
        const snapshots = await db.getAll(...refs);
        return ids.filter((id, index) => isTerminalReceiptForDashBooking(snapshots[index]?.data(), id));
      }
    }),
    db.collection("staff").get(),
    db.collection("appointments")
      .where("date", ">=", minDate)
      .where("date", "<=", duplicateDateRange.endDate)
      .get(),
    db.collection(DASH_RECEIPT_COLLECTION)
      .where("detail.date", ">=", minDate)
      .where("detail.date", "<=", duplicateDateRange.endDate)
      .limit(100)
      .get()
  ]);
  const staffRecords = [
    { id: ANYONE_ID, name: "Anyone", active: true },
    ...staffSnap.docs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }))
  ];
  const appointments = appointmentSnap.docs.map(docSnap => ({ id: docSnap.id, ref: docSnap.ref, ...docSnap.data() }));
  const duplicateBookingCandidates = [
    ...appointments.map(appointmentToDuplicateCandidate),
    ...receiptSnap.docs.map(docSnap => dashReceiptToDuplicateCandidate({
      id: docSnap.id,
      ...docSnap.data()
    }))
  ];
  const report = { scanned: 0, alerted: 0, matchedExisting: 0, ignored: 0, ambiguous: 0 };

  for (const detail of observed.appointments || []) {
    report.scanned += 1;
    const ignoreReason = getDashMonitorIgnoreReason(detail);
    if (ignoreReason || !detail?.dashBookingId) {
      report.ignored += 1;
      continue;
    }
    const entityId = getDashRequestDocumentId(detail.dashBookingId);
    const canonicalRef = db.collection(DASH_RECEIPT_COLLECTION).doc(entityId);
    const canonicalSnap = await canonicalRef.get();
    if (canonicalSnap.exists && isTerminalReceiptForDashBooking(canonicalSnap.data(), detail.dashBookingId)) {
      report.ignored += 1;
      continue;
    }

    const localStaff = resolveLocalStaffForDashName(staffRecords, detail.staffName, mappings);
    const monitoredDetail = buildDashMonitorDetail(detail, localStaff);
    const possibleDuplicateWarning = buildPossibleDuplicateBookingWarning(
      findPossibleDuplicateBookings({
        id: entityId,
        dashBookingId: detail.dashBookingId,
        source: "dash_booking",
        client: detail.client,
        date: detail.date,
        start: detail.start,
        service: detail.service
      }, duplicateBookingCandidates)
    );
    const availability = await checkDashMonitorAvailability(db, monitoredDetail, localStaff, appointments);
    const match = availability.match;
    const messageRef = db.collection("staffMessages").doc(`dash_calendar_${entityId}`);
    const batch = db.batch();

    if (match.appointment) {
      const appointmentRef = db.collection("appointments").doc(match.appointment.id);
      await db.runTransaction(async transaction => {
        const privateRef = db.collection("appointmentPrivate").doc(match.appointment.id);
        const privateSnap = await transaction.get(privateRef);
        let clientIdentity = privateSnap.exists
          ? identityFromPrivateData(privateSnap.data() || {})
          : null;
        if (!clientIdentity && detail.dashClientId) {
          clientIdentity = await planExternalClientIdentityInTransaction({
            transaction,
            db,
            FieldValue,
            provider: "dash_booking",
            externalId: detail.dashClientId,
            clientName: detail.client
          });
        }
        const linkedAppointment = {
          ...match.appointment,
          source: "dash_booking",
          dashBookingId: detail.dashBookingId,
          dashOriginDate: detail.date,
          dashOriginStart: detail.start,
          dashOriginDuration: detail.duration,
          dashOriginStaffName: detail.staffName || "",
          hasClientHistory: Boolean(clientIdentity?.clientProfileId)
        };
        transaction.set(appointmentRef, {
          source: linkedAppointment.source,
          dashBookingId: linkedAppointment.dashBookingId,
          dashOriginDate: linkedAppointment.dashOriginDate,
          dashOriginStart: linkedAppointment.dashOriginStart,
          dashOriginDuration: linkedAppointment.dashOriginDuration,
          dashOriginStaffName: linkedAppointment.dashOriginStaffName,
          hasClientHistory: linkedAppointment.hasClientHistory,
          dashCalendarMatchedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        if (clientIdentity) {
          applyClientIdentityPlan(transaction, clientIdentity, FieldValue);
          writeClientAppointmentRecords(transaction, {
            db,
            FieldValue,
            appointmentId: match.appointment.id,
            appointment: linkedAppointment,
            identity: clientIdentity
          });
        }
      });
      batch.set(db.collection("activityLog").doc(), buildDashActivityLogDoc({
        FieldValue,
        detail: monitoredDetail,
        eventType: "dash_appointment_matched",
        entityType: "appointment",
        entityId: match.appointment.id,
        staffId: match.appointment.staffId || localStaff?.id || "",
        message: `Dash Booking source linked to the existing calendar appointment (${match.confidence}).`
      }));
      const messageDoc = buildDashMonitorMessageDoc({
        FieldValue,
        Timestamp,
        detail: monitoredDetail,
        localStaff,
        staffRecords,
        possibleDuplicateWarning,
        availability
      });
      messageDoc.title = "Dash Booking appointment received";
      messageDoc.body = [
        "NEW APPOINTMENT RECEIVED THROUGH DASH BOOKING",
        `${detail.client || "A client"} · ${detail.date || "Unknown date"} at ${minutesToTime(slotToMinutes(detail.start))}.`,
        detail.service || "",
        "",
        `Booked with ${detail.staffName || localStaff?.name || "a technician"}.`,
        "This appointment is already in Calendar.",
        ...(possibleDuplicateWarning ? ["", possibleDuplicateWarning] : [])
      ].filter(Boolean).join("\n");
      messageDoc.entityType = "appointment";
      messageDoc.entityId = match.appointment.id;
      messageDoc.dashImportStatus = "matched_existing";
      batch.set(messageRef, messageDoc);
      batch.set(canonicalRef, {
        dashBookingId: detail.dashBookingId,
        status: "matched_existing",
        monitorOnly: true,
        localAppointmentId: match.appointment.id,
        matchConfidence: match.confidence,
        detail: monitoredDetail,
        processedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      await batch.commit();
      duplicateBookingCandidates.push(dashReceiptToDuplicateCandidate({
        id: entityId,
        dashBookingId: detail.dashBookingId,
        status: "matched_existing",
        detail: monitoredDetail
      }));
      report.matchedExisting += 1;
      continue;
    }

    const messageDoc = buildDashMonitorMessageDoc({
      FieldValue,
      Timestamp,
      detail: monitoredDetail,
      localStaff,
      staffRecords,
      possibleDuplicateWarning,
      availability
    });
    if (match.confidence === "ambiguous") {
      messageDoc.title = "Dash Booking needs review";
      messageDoc.body += "\n\nMore than one Calendar appointment may match. Please check manually.";
      messageDoc.importantStaffIds = messageDoc.audienceStaffIds;
      report.ambiguous += 1;
    }
    batch.set(messageRef, messageDoc);
    batch.set(canonicalRef, {
      dashBookingId: detail.dashBookingId,
      status: "calendar_alerted",
      notificationKey: entityId,
      monitorOnly: true,
      localStaffId: localStaff?.id || "",
      matchConfidence: match.confidence,
      detail: monitoredDetail,
      processedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    await batch.commit();
    duplicateBookingCandidates.push(dashReceiptToDuplicateCandidate({
      id: entityId,
      dashBookingId: detail.dashBookingId,
      status: "calendar_alerted",
      detail: monitoredDetail
    }));
    report.alerted += 1;
  }
  return report;
}

async function initializeDashIncomingBaseline({ db, FieldValue, client }) {
  const items = await client.readDashEvents({
    knownNotificationKeys: new Set(),
    limit: 50,
    minDate: dateKeyInTimeZone()
  });
  const batch = db.batch();
  let canonical = 0;
  for (const item of items) {
    const notificationRef = db.collection(DASH_RECEIPT_COLLECTION).doc(item.notificationKey);
    const base = {
      notificationKey: item.notificationKey,
      status: item.detail ? "baseline" : "baseline_parse_error",
      processedAt: FieldValue.serverTimestamp()
    };
    if (item.detail?.dashBookingId) {
      const appointmentId = getDashRequestDocumentId(item.detail.dashBookingId);
      batch.set(notificationRef, {
        ...base,
        dashBookingId: item.detail.dashBookingId,
        canonicalReceiptId: appointmentId
      }, { merge: true });
      batch.set(db.collection(DASH_RECEIPT_COLLECTION).doc(appointmentId), {
        dashBookingId: item.detail.dashBookingId,
        notificationKey: item.notificationKey,
        status: "baseline",
        processedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      canonical += 1;
    } else {
      batch.set(notificationRef, base, { merge: true });
    }
  }
  batch.set(db.collection(DASH_CONFIG_COLLECTION).doc("runtime"), {
    inboundBaselineComplete: true,
    inboundBaselineAt: FieldValue.serverTimestamp(),
    inboundBaselineCount: canonical
  }, { merge: true });
  await batch.commit();
  return {
    baselineInitialized: true,
    scanned: items.length,
    canonical,
    imported: 0,
    conflict: 0,
    duplicate: 0,
    unmapped: 0,
    parseError: items.length - canonical
  };
}

async function runDashSyncCycle({
  db,
  FieldValue,
  Timestamp,
  email,
  password,
  executablePath = "",
  config: suppliedConfig = null,
  calendarMonitorHorizonDays = 1
}) {
  const config = suppliedConfig
    ? buildDefaultConfig(suppliedConfig)
    : await loadDashConfig(db);
  const runRef = db.collection(DASH_RUN_COLLECTION).doc();
  if (!config.enabled) {
    await runRef.set({
      status: "disabled",
      startedAt: FieldValue.serverTimestamp(),
      finishedAt: FieldValue.serverTimestamp(),
      config
    });
    return { status: "disabled", config };
  }

  await runRef.set({ status: "running", startedAt: FieldValue.serverTimestamp(), config });
  const pendingQueueSnap = await db.collection(DASH_QUEUE_COLLECTION)
    .where("status", "==", "pending")
    .limit(1)
    .get();
  const hasPendingQueue = !pendingQueueSnap.empty;
  if (!dashCycleNeedsBrowser(config, hasPendingQueue)) {
    const client = createDashBrowserClient(null, { dryRun: true });
    const queue = hasPendingQueue
      ? await processDashQueue({
          db,
          FieldValue,
          client,
          dryRun: true,
          limit: config.queueLimit
        })
      : { scanned: 0, created: 0, adopted: 0, updated: 0, recreated: 0, replaced: 0, deleted: 0, noop: 0, failed: 0, dryRun: 0 };
    const report = {
      status: "completed",
      queue,
      incoming: { disabled: true },
      browserStarted: false,
      config
    };
    await runRef.set({ ...report, finishedAt: FieldValue.serverTimestamp() }, { merge: true });
    return report;
  }

  if (!String(email || "").trim() || !String(password || "")) {
    const error = new Error("Dash Booking protected sign-in values are not configured.");
    await runRef.set({
      status: "failed",
      error: sanitizeError(error),
      finishedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    throw error;
  }
  let browser;
  let stage = "browser_start";
  try {
    browser = await launchDashBrowser({ executablePath });
    stage = "sign_in";
    const page = await createAuthenticatedDashPage(browser, { email, password });
    console.info("Dash Booking sign-in verified");
    stage = "read_notifications";
    const client = createDashBrowserClient(page, { dryRun: config.monitorOnly || !config.writeEnabled });
    const mappings = await loadDashMappings(db);
    if (config.inboundEnabled && config.monitorOnly && config.inboundBaselineComplete) {
      try {
        await refreshLegacyDashAlerts({ db, FieldValue, Timestamp, mappings });
      } catch (error) {
        // A repair of old messages must not prevent reading new Dash events.
        console.warn("Dash Booking legacy alert refresh failed", { code: error?.code || "unknown" });
      }
    }
    const incomingNotifications = config.inboundEnabled
      ? config.inboundBaselineComplete
        ? config.monitorOnly
          ? await processDashMonitorAlerts({ db, FieldValue, Timestamp, client, mappings })
          : await processDashIncoming({ db, FieldValue, Timestamp, client, mappings })
        : await initializeDashIncomingBaseline({ db, FieldValue, client })
      : { disabled: true };
    let incomingCalendar = { disabled: true };
    console.info("Dash Booking notification pass completed", {
      scanned: incomingNotifications.scanned ?? null,
      alerted: incomingNotifications.alerted ?? null,
      parseError: incomingNotifications.parseError ?? null
    });
    if (config.inboundEnabled && config.monitorOnly && config.inboundBaselineComplete) {
      stage = "read_calendar";
      const today = dateKeyInTimeZone();
      const scanDays = clampInteger(calendarMonitorHorizonDays, 1, config.horizonDays, 1);
      const offset = scanDays > 1
        ? 0
        : Math.floor(Date.now() / (15 * 60 * 1000)) % Math.max(1, config.horizonDays);
      incomingCalendar = await processDashCalendarMonitorAlerts({
        db,
        FieldValue,
        Timestamp,
        client,
        mappings,
        startDate: addDateKeyDays(today, offset),
        horizonDays: scanDays
      });
    }
    const incoming = { notifications: incomingNotifications, calendar: incomingCalendar };
    stage = "queue";
    const queue = config.monitorOnly
      ? { disabled: true, reason: "monitor_only" }
      : await processDashQueue({
          db,
          FieldValue,
          client,
          dryRun: !config.writeEnabled,
          limit: config.queueLimit
        });
    const report = { status: "completed", queue, incoming, browserStarted: true, config };
    await runRef.set({ ...report, finishedAt: FieldValue.serverTimestamp() }, { merge: true });
    console.info("Dash Booking sync completed", {
      inboundEnabled: config.inboundEnabled,
      monitorOnly: config.monitorOnly,
      notificationsScanned: incomingNotifications.scanned ?? null,
      notificationsAlerted: incomingNotifications.alerted ?? null,
      calendarScanned: incomingCalendar.scanned ?? null,
      calendarAlerted: incomingCalendar.alerted ?? null
    });
    return report;
  } catch (error) {
    console.warn("Dash Booking sync failed", { stage });
    await runRef.set({
      status: "failed",
      stage,
      error: sanitizeError(error),
      finishedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    throw error;
  } finally {
    if (browser) await browser.close();
  }
}

async function refreshLegacyDashAlerts({ db, FieldValue, Timestamp, mappings }) {
  const today = dateKeyInTimeZone();
  const [messages, staffSnap] = await Promise.all([
    db.collection("staffMessages").where("dashImportStatus", "==", "pending").get(),
    db.collection("staff").get()
  ]);
  const staffRecords = [{ id: ANYONE_ID, name: "Anyone" },
    ...staffSnap.docs.map(doc => ({ ...doc.data(), id: doc.id }))];
  let reviewed = 0;
  for (const doc of messages.docs) {
    const message = doc.data();
    if (message.dashAddAvailability || !message.dashImportReceiptId) continue;
    const receipt = (await db.collection(DASH_RECEIPT_COLLECTION).doc(message.dashImportReceiptId).get()).data();
    const detail = receipt?.detail;
    if (!detail?.date || detail.date < today) continue;
    if (reviewed++ >= 30) break;
    const staff = resolveLocalStaffForDashName(staffRecords, detail?.staffName, mappings);
    let availability = { status: "unavailable" };
    if (["canceled", "rescheduled"].includes(receipt?.status)) availability = { status: receipt.status };
    else if (detail?.dashBookingId && !getDashMonitorIgnoreReason(detail)) {
      availability = await checkDashMonitorAvailability(db, buildDashMonitorDetail(detail, staff), staff);
    }
    if (!detail?.dashBookingId) {
      await doc.ref.update({ dashAddAvailability: "unavailable" });
      continue;
    }
    const warning = String(message.body || "").match(/⚠️ POSSIBLE DUPLICATE BOOKING[\s\S]*$/)?.[0] || "";
    const updated = buildDashMonitorMessageDoc({
      FieldValue, Timestamp, detail, localStaff: staff, staffRecords,
      availability, possibleDuplicateWarning: warning
    });
    await db.runTransaction(async tx => {
      const snapshot = await tx.get(doc.ref);
      if (!snapshot.exists || snapshot.data()?.dashImportStatus !== "pending" ||
        snapshot.data()?.dashAddAvailability) return;
      const { body, dashImportReceiptId, dashImportStatus, dashAddAvailability,
        dashPossibleDuplicate, entityType, entityId } = updated;
      tx.update(doc.ref, { body, dashImportReceiptId, dashImportStatus, dashAddAvailability,
        dashPossibleDuplicate, entityType, entityId });
    });
  }
}

module.exports = {
  APPOINTMENT_SCHEDULE_COLLECTION,
  DASH_CONFIG_COLLECTION,
  DASH_AUDIT_COLLECTION,
  DASH_ISSUE_COLLECTION,
  DASH_LINK_COLLECTION,
  DASH_MAPPING_COLLECTION,
  DASH_QUEUE_COLLECTION,
  DASH_RECEIPT_COLLECTION,
  DASH_RUN_COLLECTION,
  addDateKeyDays,
  buildDashMessageDoc,
  buildDashMonitorDetail,
  buildDashMonitorMessage,
  buildDashMonitorOutcomeMessage,
  checkDashMonitorAvailability,
  classifyDashMonitorAvailability,
  DASH_AVAILABILITY_TEXT,
  buildDashMonitorMessageDoc,
  findDashCalendarMatch,
  buildDashOutboundMismatchMessage,
  buildDashActivityLogDoc,
  buildDashEventDocumentId,
  buildDefaultConfig,
  canRetryDashImportReceipt,
  dashCycleNeedsBrowser,
  dateKeyInTimeZone,
  collectDashAuditState,
  enqueueDashReconciliation,
  enqueueDashSource,
  getDashPollingWindow,
  getDashMonitorIgnoreReason,
  getDailyReconciliationWindows,
  getReconciliationRange,
  getWeeklyOffOccurrencesForDate,
  importDashAppointment,
  processDashCalendarMonitorAlerts,
  cancelDashAppointment,
  rescheduleDashAppointment,
  initializeDashIncomingBaseline,
  loadDashConfig,
  loadDashMappings,
  isTerminalIncomingStatus,
  isTerminalReceiptForDashBooking,
  makeWeeklyOccurrence,
  processDashIncoming,
  processDashMonitorAlerts,
  processDashQueue,
  runDashAudit,
  runDashAuditWithBrowser,
  runDashSyncCycle,
  resolveStableDashLink,
  sanitizeError,
  weekdayForDateKey,
  weeklyRuleActiveOnDate
};
