"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const calendarHtml = fs.readFileSync(
  path.join(__dirname, "..", "..", "salon-calendar", "index.html"),
  "utf8"
);
const functionsSource = fs.readFileSync(path.join(__dirname, "index.js"), "utf8");

const calendarStyles = fs.readFileSync(path.join(__dirname, '../../salon-calendar/calendar-layout.css'), 'utf8');

test("appointment layout separates Client, Group, and Client History", () => {
  const clientIndex = calendarHtml.indexOf('class="ap-row ap-client-row"');
  const groupIndex = calendarHtml.indexOf('id="appointmentGroupRow"');
  const historyIndex = calendarHtml.indexOf('id="clientHistoryLinkRow"');
  const serviceIndex = calendarHtml.indexOf('>Service</div>', historyIndex);
  assert.ok(clientIndex >= 0);
  assert.ok(groupIndex > clientIndex);
  assert.ok(historyIndex > groupIndex);
  assert.ok(serviceIndex > historyIndex);
  assert.match(calendarHtml, /appointmentGroupRow\?\.classList\.toggle\('is-hidden', !canEditGroup\)/);
});

test("appointment group stays beside Client for staff and on its own row for managers", () => {
  assert.match(
    calendarHtml,
    /class="ap-row ap-client-row"[\s\S]*?id="aClient"[\s\S]*?id="appointmentGroupStaffReadonly"/
  );
  assert.match(
    calendarHtml,
    /id="appointmentGroupRow"[\s\S]*?<span class="ap-label">Group<\/span>[\s\S]*?id="appointmentGroupWrap"/
  );
  assert.match(calendarStyles, /grid-template-columns: max-content minmax\(0, 2fr\) minmax\(0, 1fr\)/);
  assert.match(calendarHtml, /appointmentGroupStaffReadonly\.classList\.toggle\('is-hidden', canEditGroup \|\| !text\)/);
  assert.doesNotMatch(calendarHtml, /id="appointmentGroupReadonly"/);
  assert.match(calendarHtml, /const suffix = names\.length \? ' - ' \+ names\.join\(', '\) : '';/);
  assert.match(calendarStyles, /\.appointment-group-select \{[\s\S]*?max-width: calc\(100% - 44px\);/);
  assert.match(calendarStyles, /\.appointment-group-select \{[\s\S]*?text-overflow: ellipsis;/);
  assert.doesNotMatch(calendarStyles, /\.appointment-group-select\.has-overflow/);
  assert.doesNotMatch(calendarHtml, /updateAppointmentGroupSelectOverflow/);
});

test("Client History uses stacked modals and preserves the appointment editor", () => {
  assert.match(calendarHtml, /id="clientHistoryModal" class="modal hidden"/);
  assert.match(calendarHtml, /id="clientHistoryDetailModal" class="modal hidden"/);
  assert.match(calendarHtml, /appointmentModal\.inert = true/);
  assert.match(calendarHtml, /appointmentModal\.inert = false/);
  assert.match(calendarHtml, /getAppointmentClientHistory\(\{ appointmentId: appointment\.id \}\)/);
});

test("Client History uses the compact minimal table treatment", () => {
  const historyModalStart = calendarHtml.indexOf('id="clientHistoryModal"');
  const historyDetailStart = calendarHtml.indexOf('id="clientHistoryDetailModal"');
  const historyModalHtml = calendarHtml.slice(historyModalStart, historyDetailStart);

  assert.doesNotMatch(historyModalHtml, /aria-label="Close Client History">×<\/button>/);
  assert.match(historyModalHtml, /Details<span class="client-history-header-note">\(Tap to Open\)<\/span>/);
  assert.match(calendarStyles, /\.client-history-client-name \{\s*font-weight: 700;/);
  assert.match(calendarStyles, /\.client-history-table-wrap \{[\s\S]*?overflow: auto;[\s\S]*?margin-top: 10px;[\s\S]*?-webkit-overflow-scrolling: touch;/);
  assert.match(calendarStyles, /\.client-history-table \{[\s\S]*?width: max-content;[\s\S]*?min-width: 0;/);
  assert.match(calendarStyles, /\.client-history-details-link \{[\s\S]*?text-decoration: none;/);
});

test("Client History phone is conditionally returned only to a manager", () => {
  assert.match(functionsSource, /\["manager", "staff"\]\.includes\(actor\.role\)/);
  assert.match(functionsSource, /actor\.role === "manager"[\s\S]*?\? \{ phone:/);
  assert.match(calendarHtml, /currentUserRole === 'manager' && result\.phone/);
});

test("Client History anchors identity to the normalized phone and staff to the appointment", () => {
  assert.doesNotMatch(functionsSource, /\.where\("client", "in"/);
  assert.match(functionsSource, /\.where\("clientId", "==", clientId\)/);
  assert.match(functionsSource, /staffId: String\(appointment\?\.staffId \|\| entry\.staffId \|\| ""\)/);
  assert.match(functionsSource, /historyRecords\.forEach\(record =>/);
});

test("Appointment History is offered for changed calendar appointments", () => {
  assert.match(calendarHtml, /id="appointmentHistoryLink"[^>]*>Appointment History<\/button>/);
  assert.match(calendarHtml, /function supportsAppointmentHistory\(appointment\)/);
  assert.match(calendarHtml, /source !== 'online_booking' && source !== 'dash_booking'/);
  assert.match(calendarHtml, /Number\(appointment\.revision\) > 1/);
  assert.match(calendarHtml, /action && action !== 'create'/);
  assert.match(calendarHtml, /updateClientHistoryLink\(a\);\s*updateAppointmentHistoryLink\(a\);/);
});

test("Appointment History reads existing activity logs without storing a second history", () => {
  assert.match(calendarHtml, /collection\(db, 'activityLog'\)[\s\S]*?where\('entityId', '==', appointment\.id\)/);
  assert.match(calendarHtml, /getStaffActivityLog\(\{ logDate \}\)/);
  assert.match(calendarHtml, /APPOINTMENT_HISTORY_CREATION_EVENTS\.has\(entry\?\.eventType\)/);
  assert.match(calendarHtml, /Appointment History[\s\S]*?Date \/ Time[\s\S]*?Changed by[\s\S]*?Tap to Open/);
  assert.doesNotMatch(functionsSource, /exports\.getAppointmentHistory = onCall/);
  assert.doesNotMatch(functionsSource, /collection\("appointmentHistory"\)/);
});

test("each appointment exposes one source-appropriate history link", () => {
  assert.match(calendarHtml, /function supportsAppointmentHistory\(appointment\)/);
  assert.match(calendarHtml, /usesClientHistory = source === 'online_booking' \|\| source === 'dash_booking'/);
  assert.match(calendarHtml, /source !== 'online_booking' && source !== 'dash_booking'/);
  assert.match(calendarHtml, /if \(!hasManualAppointmentUpdates\(appointment\)\) return;/);
});

test("Anyone requests store the original choice and actual technician", () => {
  assert.match(functionsSource, /requestedStaffId,/);
  assert.match(functionsSource, /autoAssignedFromAnyone: requestedStaffId === ANYONE_ID/);
  assert.match(functionsSource, /anyoneAssignedStaffId: requestedStaffId === ANYONE_ID \? assignedStaffId : null/);
  assert.match(functionsSource, /Assigned to <b>\$\{staffName\}<\/b> by the Anyone rotation\./);
  assert.match(functionsSource, /importantToAllStaff: requestedStaffId === ANYONE_ID/);
  assert.match(functionsSource, /importantToAllStaff: before\.requestedStaffId === ANYONE_ID \|\| before\.autoAssignedFromAnyone === true/);
});

test("manual Anyone messages are Important for every active technician", () => {
  assert.match(calendarHtml, /const anyoneRelated = staffId === ANYONE_ID \|\| additionalImportantStaffIds\.includes\(ANYONE_ID\)/);
  assert.match(calendarHtml, /importantStaffIds = anyoneRelated[\s\S]*?recipients\.map\(recipient => recipient\.id\)/);
  assert.match(calendarHtml, /staffDefaultPriority: anyoneRelated \? 'key' : 'secondary'/);
});
