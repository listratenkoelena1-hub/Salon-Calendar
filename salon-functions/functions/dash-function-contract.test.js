"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const functionsSource = fs.readFileSync(path.join(__dirname, "index.js"), "utf8");
const runnerSource = fs.readFileSync(path.join(__dirname, "dash-sync-runner.js"), "utf8");

test("registers disabled-by-default Dash triggers and protected scheduled credentials", () => {
  assert.match(functionsSource, /exports\.dashAppointmentWritten = onDocumentWritten/);
  assert.match(functionsSource, /exports\.dashOffWorkWritten = onDocumentWritten/);
  assert.match(functionsSource, /exports\.dashWeeklyOffWritten = onDocumentWritten/);
  assert.match(functionsSource, /exports\.dashStaffMappingWritten = onDocumentWritten/);
  assert.match(functionsSource, /exports\.dashSyncConfigWritten = onDocumentWritten/);
  assert.match(functionsSource, /exports\.dashSyncEveryFifteenMinutes = onSchedule/);
  assert.doesNotMatch(functionsSource, /exports\.dashReconcileDaily = onSchedule/);
  assert.match(functionsSource, /getDashPollingWindow\(new Date\(\), SALON_TIME_ZONE\)/);
  assert.match(functionsSource, /reason: "outside_active_hours"/);
  assert.match(functionsSource, /pollingWindow\.morningReconciliation && config\.dailyReconciliationEnabled && !config\.monitorOnly/);
  assert.match(functionsSource, /getDailyReconciliationWindows\(today, config\.horizonDays\)/);
  assert.doesNotMatch(functionsSource, /enqueueDashReconciliation\(\{ db, FieldValue, horizonDays: 0 \}\)/);
  assert.match(functionsSource, /secrets: \[DASH_BOOKING_EMAIL, DASH_BOOKING_PASSWORD\]/);
  assert.match(functionsSource, /if \(!config\.enabled\) return \{ skipped: true, reason: "disabled" \};/);
});

test("monitor-only mode cannot queue or execute outbound Dash changes", () => {
  assert.match(functionsSource, /if \(!config\.enabled \|\| config\.monitorOnly\) return \{ skipped: true/);
  assert.match(functionsSource, /after\.enabled !== true \|\| after\.monitorOnly === true/);
  assert.match(runnerSource, /dryRun: config\.monitorOnly \|\| !config\.writeEnabled/);
  assert.match(runnerSource, /config\.monitorOnly[\s\S]*?processDashMonitorAlerts/);
  assert.match(runnerSource, /queue = config\.monitorOnly[\s\S]*?reason: "monitor_only"/);
  assert.match(runnerSource, /status: "alerted"[\s\S]*?monitorOnly: true/);
  assert.match(functionsSource, /exports\.addDashMonitorAppointment = onCall/);
  assert.match(functionsSource, /allowConflictRetry: true/);
  assert.match(functionsSource, /requestedByLabel: actor\.label/);
  assert.match(functionsSource, /requestedByKey: actor\.staffId \|\| actor\.uid/);
  assert.match(functionsSource, /request\.data\?\.preview === true/);
  assert.match(functionsSource, /status: "draft"/);
  assert.match(functionsSource, /sanitizeAppointmentForm\(request\.data\.appointment, actor\)/);
  assert.match(functionsSource, /if \(result\.status === "imported"\) return result;/);
  assert.match(functionsSource, /if \(!request\.data\?\.appointment\) \{\s*throw new HttpsError\("invalid-argument", "Save the appointment draft/);
  assert.doesNotMatch(runnerSource, /processDashIncoming/);
  assert.match(runnerSource, /Dash appointment import requires a signed-in Calendar actor/);
  assert.match(functionsSource, /messageUpdate\.eventType = "dash_appointment_added"/);
  assert.match(functionsSource, /messageUpdate\.eventType = "dash_appointment_conflict"/);
  assert.match(runnerSource, /visibleToAllStaff: true/);
  assert.match(runnerSource, /dashImportReceiptId: canOpenDraft \? entityId : null/);
  assert.match(functionsSource, /\["available", "insufficient"\]\.includes\(availability\.status\)/);
});

test("saving a Dash draft updates existing alert cards in the same transaction without creating a success message", () => {
  const importer = runnerSource.split("async function importDashAppointment(")[1]
    .split("async function processDashMonitorAlerts(")[0];
  assert.match(importer, /const originalAlerts = await Promise\.all\(\["dash_monitor_", "dash_calendar_"\]/);
  const success = importer.slice(importer.indexOf("for (const alert of originalAlerts)"));
  assert.match(success, /if \(!alert\.exists\) continue;\s*transaction\.update\(alert\.ref,/);
  assert.match(success, /dashImportReceiptId: null/);
  assert.match(success, /dashImportRequestedBy: effectiveActorLabel/);
  assert.doesNotMatch(importer, /transaction\.set\(staffMessageRef,[\s\S]{0,300}eventType: "dash_appointment_added"/);
});

test("does not expose the retired in-calendar Dash audit callables", () => {
  assert.doesNotMatch(functionsSource, /exports\.managerRunDashBookingAudit/);
  assert.doesNotMatch(functionsSource, /exports\.managerGetLatestDashBookingAudit/);
  assert.doesNotMatch(functionsSource, /exports\.managerApplyDashBookingAudit/);
  assert.doesNotMatch(runnerSource, /auditSummaryOnly/);
  assert.match(runnerSource, /createDashBrowserClient\(page, \{ dryRun: true \}\)/);
});
