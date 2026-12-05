"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  addDateKeyDays,
  buildDashActivityLogDoc,
  buildDashMessageDoc,
  buildDashMonitorDetail,
  buildDashMonitorMessage,
  buildDashMonitorOutcomeMessage,
  buildDashMonitorMessageDoc,
  classifyDashMonitorAvailability,
  buildDashOutboundMismatchMessage,
  buildDefaultConfig,
  canRetryDashImportReceipt,
  dashCycleNeedsBrowser,
  dateKeyInTimeZone,
  getDailyReconciliationWindows,
  getDashPollingWindow,
  getDashMonitorIgnoreReason,
  getReconciliationRange,
  getWeeklyOffOccurrencesForDate,
  findDashCalendarMatch,
  isTerminalIncomingStatus,
  isTerminalReceiptForDashBooking,
  makeWeeklyOccurrence,
  processDashMonitorAlerts,
  resolveStableDashLink,
  weekdayForDateKey,
  weeklyRuleActiveOnDate
} = require("./dash-sync-runner");

test("keeps the Dash bridge disabled unless the server config explicitly enables it", () => {
  assert.deepEqual(buildDefaultConfig(), {
    enabled: false,
    writeEnabled: false,
    inboundEnabled: false,
    monitorOnly: false,
    inboundBaselineComplete: false,
    initialApplyEnabled: false,
    dailyReconciliationEnabled: true,
    horizonDays: 30,
    queueLimit: 25
  });
  assert.deepEqual(buildDefaultConfig({
    enabled: true,
    writeEnabled: true,
    inboundEnabled: true,
    monitorOnly: true,
    inboundBaselineComplete: false,
    horizonDays: 999,
    queueLimit: 0
  }), {
    enabled: true,
    writeEnabled: false,
    inboundEnabled: true,
    monitorOnly: true,
    inboundBaselineComplete: false,
    initialApplyEnabled: false,
    dailyReconciliationEnabled: true,
    horizonDays: 30,
    queueLimit: 1
  });
});

test("retries incomplete incoming receipts but not terminal Dash outcomes", () => {
  assert.equal(isTerminalIncomingStatus("imported"), true);
  assert.equal(isTerminalIncomingStatus("canceled"), true);
  assert.equal(isTerminalIncomingStatus("rescheduled"), true);
  assert.equal(isTerminalIncomingStatus("conflict"), true);
  assert.equal(isTerminalIncomingStatus("duplicate"), true);
  assert.equal(isTerminalIncomingStatus("alerted"), true);
  assert.equal(isTerminalIncomingStatus("monitor_ignored"), true);
  assert.equal(isTerminalIncomingStatus("calendar_alerted"), true);
  assert.equal(isTerminalIncomingStatus("matched_existing"), true);
  assert.equal(isTerminalIncomingStatus("baseline"), true);
  assert.equal(isTerminalIncomingStatus("baseline_parse_error"), true);
  assert.equal(isTerminalIncomingStatus("unmapped_staff"), false);
  assert.equal(isTerminalIncomingStatus("parse_error"), false);
});

test("a user-triggered Dash import rechecks alerted receipts for appointment and off-work conflicts", () => {
  assert.equal(canRetryDashImportReceipt("alerted", true), true);
  assert.equal(canRetryDashImportReceipt("calendar_alerted", true), true);
  assert.equal(canRetryDashImportReceipt("conflict", true), true);
  assert.equal(canRetryDashImportReceipt("imported", true), false);
  assert.equal(canRetryDashImportReceipt("duplicate", true), false);
  assert.equal(canRetryDashImportReceipt("alerted", false), false);
});

test("calendar fallback links one strong local match even after a Dash notification was read", () => {
  const detail = {
    dashBookingId: "dash-42",
    date: "2026-11-05",
    start: 12,
    client: "Miss Rosa",
    service: "Gel polish manicure"
  };
  const result = findDashCalendarMatch(detail, [{
    id: "rose-appointment",
    date: "2026-11-05",
    start: 12,
    staffId: "olga",
    client: "Miss Rosa",
    note: "Gel polish manicure"
  }], { id: "olga" });
  assert.equal(result.appointment.id, "rose-appointment");
  assert.equal(result.confidence, "placement_client_service");
});

test("calendar fallback refuses to guess between ambiguous local appointments", () => {
  const detail = {
    dashBookingId: "dash-43",
    date: "2026-11-05",
    start: 12,
    client: "Barbara",
    service: "Manicure"
  };
  const duplicate = {
    date: "2026-11-05",
    start: 12,
    staffId: "olga",
    client: "Barbara",
    note: "Manicure"
  };
  const result = findDashCalendarMatch(detail, [
    { id: "one", ...duplicate },
    { id: "two", ...duplicate }
  ], { id: "olga" });
  assert.equal(result.appointment, null);
  assert.equal(result.confidence, "ambiguous");
});

test("deduplicates changing Dash notification labels by the permanent appointment id", () => {
  assert.equal(isTerminalReceiptForDashBooking({
    dashBookingId: "dash-appointment-19",
    status: "baseline"
  }, "dash-appointment-19"), true);
  assert.equal(isTerminalReceiptForDashBooking({
    dashBookingId: "dash-appointment-19",
    status: "alerted"
  }, "dash-appointment-19"), true);
  assert.equal(isTerminalReceiptForDashBooking({
    dashBookingId: "dash-appointment-19",
    status: "running"
  }, "dash-appointment-19"), false);
  assert.equal(isTerminalReceiptForDashBooking({
    dashBookingId: "another-appointment",
    status: "baseline"
  }, "dash-appointment-19"), false);
});

test("never alerts for old or no-longer-active Dash appointments", () => {
  const now = new Date("2026-10-21T16:00:00Z");
  assert.equal(getDashMonitorIgnoreReason({
    date: "2026-10-19",
    dashStatus: "confirmed"
  }, now), "past_appointment");
  assert.equal(getDashMonitorIgnoreReason({
    date: "2026-10-21",
    dashStatus: "canceled"
  }, now), "appointment_not_active");
  assert.equal(getDashMonitorIgnoreReason({
    date: "2026-10-21",
    dashStatus: "confirmed"
  }, now), "");
  assert.equal(getDashMonitorIgnoreReason({
    date: "2026-10-30",
    dashStatus: "confirmed"
  }, now), "");
});

test("starts Chromium only for inbound polling or real pending writes", () => {
  assert.equal(dashCycleNeedsBrowser({ inboundEnabled: false, writeEnabled: false }, false), false);
  assert.equal(dashCycleNeedsBrowser({ inboundEnabled: false, writeEnabled: false }, true), false);
  assert.equal(dashCycleNeedsBrowser({ inboundEnabled: false, writeEnabled: true }, false), false);
  assert.equal(dashCycleNeedsBrowser({ inboundEnabled: false, writeEnabled: true }, true), true);
  assert.equal(dashCycleNeedsBrowser({ inboundEnabled: true, writeEnabled: false }, false), true);
});

test("accepts a synchronized Block Time only after its stable Dash id is known", () => {
  assert.equal(resolveStableDashLink({ observedKey: "visual-only" }), null);
  assert.deepEqual(resolveStableDashLink({
    dashBlockId: "dash-block-1",
    editUrl: "https://www.partnersdash.com/appointments/block-time?aid=dash-block-1"
  }), {
    dashBlockId: "dash-block-1",
    editUrl: "https://www.partnersdash.com/appointments/block-time?aid=dash-block-1"
  });
  assert.deepEqual(resolveStableDashLink({}, {
    dashBlockId: "dash-block-legacy",
    editUrl: "https://www.partnersdash.com/appointments/block-time?aid=dash-block-legacy"
  }), {
    dashBlockId: "dash-block-legacy",
    editUrl: "https://www.partnersdash.com/appointments/block-time?aid=dash-block-legacy"
  });
});

test("accepts Firebase scheduler offsets while polling hourly before opening and every fifteen minutes during business hours", () => {
  const atEdmonton = (hour, minute = 0) => new Date(Date.UTC(2026, 8, 25, hour + 6, minute));

  assert.deepEqual(getDashPollingWindow(atEdmonton(6), "America/Edmonton"), {
    shouldRun: true,
    morningReconciliation: true,
    hour: 6,
    minute: 0,
    phase: "morning_reconciliation"
  });
  assert.equal(getDashPollingWindow(atEdmonton(6, 2), "America/Edmonton").phase, "morning_reconciliation");
  assert.equal(getDashPollingWindow(atEdmonton(6, 15), "America/Edmonton").shouldRun, false);
  assert.equal(getDashPollingWindow(atEdmonton(7, 2), "America/Edmonton").phase, "morning_hourly");
  assert.equal(getDashPollingWindow(atEdmonton(7), "America/Edmonton").phase, "morning_hourly");
  assert.equal(getDashPollingWindow(atEdmonton(8), "America/Edmonton").shouldRun, true);
  assert.equal(getDashPollingWindow(atEdmonton(9), "America/Edmonton").phase, "business_quarter_hour");
  assert.equal(getDashPollingWindow(atEdmonton(9, 2), "America/Edmonton").shouldRun, true);
  assert.equal(getDashPollingWindow(atEdmonton(9, 47), "America/Edmonton").shouldRun, true);
  assert.equal(getDashPollingWindow(atEdmonton(12, 15), "America/Edmonton").shouldRun, true);
  assert.equal(getDashPollingWindow(atEdmonton(18, 45), "America/Edmonton").shouldRun, true);
  assert.equal(getDashPollingWindow(atEdmonton(19), "America/Edmonton").shouldRun, true);
  assert.equal(getDashPollingWindow(atEdmonton(19, 15), "America/Edmonton").shouldRun, false);
  assert.equal(getDashPollingWindow(atEdmonton(5, 45), "America/Edmonton").phase, "closed");
});

test("handles reconciliation date keys without local DST drift", () => {
  assert.equal(addDateKeyDays("2026-03-07", 1), "2026-03-08");
  assert.equal(addDateKeyDays("2026-03-08", 1), "2026-03-09");
  assert.equal(weekdayForDateKey("2026-09-25"), 5);
  assert.equal(dateKeyInTimeZone(new Date("2026-09-26T05:30:00Z"), "America/Edmonton"), "2026-09-25");
});

test("keeps a rolling window at exactly thirty calendar days", () => {
  assert.deepEqual(getReconciliationRange("2026-09-29", 30), {
    startDate: "2026-09-29",
    endDate: "2026-10-28",
    horizonDays: 30
  });
  assert.deepEqual(getDailyReconciliationWindows("2026-09-29", 30), [
    { startDate: "2026-09-29", horizonDays: 1, purpose: "today" },
    { startDate: "2026-10-28", horizonDays: 1, purpose: "rolling_edge" }
  ]);
  assert.deepEqual(getDailyReconciliationWindows("2026-09-29", 1), [
    { startDate: "2026-09-29", horizonDays: 1, purpose: "today" }
  ]);
});

test("expands active weekly off-work rules and honors start and end dates", () => {
  const fridayRule = {
    id: "weekly-1",
    staffId: "staff-1",
    weekday: 5,
    startDate: "2026-09-01",
    endDate: "2026-10-31",
    allDay: false,
    start: 8,
    end: 12,
    enabled: true
  };
  assert.equal(weeklyRuleActiveOnDate(fridayRule, "2026-09-25"), true);
  assert.equal(weeklyRuleActiveOnDate(fridayRule, "2026-09-24"), false);
  assert.equal(weeklyRuleActiveOnDate(fridayRule, "2026-11-06"), false);
  assert.deepEqual(makeWeeklyOccurrence(fridayRule, "2026-09-25"), {
    id: "weekly_weekly-1_2026-09-25",
    date: "2026-09-25",
    staffId: "staff-1",
    allDay: false,
    start: 8,
    end: 12,
    weeklyRuleId: "weekly-1"
  });
  assert.equal(getWeeklyOffOccurrencesForDate([fridayRule], "2026-09-25", "staff-1").length, 1);
});

test("builds one canonical Important message for manager and assigned technician", () => {
  const FieldValue = { serverTimestamp: () => "SERVER_TIME" };
  const Timestamp = { fromDate: date => ({ millis: date.getTime() }) };
  const message = buildDashMessageDoc({
    FieldValue,
    Timestamp,
    message: "DASH BOOKING APPOINTMENT",
    eventType: "dash_appointment_added",
    entityType: "appointment",
    entityId: "dash_123",
    staffId: "staff-1",
    staffName: "Tanya",
    staffRecords: [
      { id: "staff-1", active: true },
      { id: "staff-2", active: true },
      { id: "retired", active: false },
      { id: "anyone", active: true }
    ]
  });
  assert.deepEqual(message.audienceStaffIds, ["staff-1", "staff-2"]);
  assert.deepEqual(message.importantStaffIds, ["staff-1"]);
  assert.equal(message.managerPriority, "key");
  assert.equal(message.staffDefaultPriority, "secondary");
  assert.equal(message.source, "dash_booking");
  assert.equal(message.title, "Dash Booking appointment");
});

test("makes every Anyone Dash message Important for every active technician", () => {
  const FieldValue = { serverTimestamp: () => "SERVER_TIME" };
  const Timestamp = { fromDate: date => ({ millis: date.getTime() }) };
  const message = buildDashMessageDoc({
    FieldValue,
    Timestamp,
    message: "DASH BOOKING APPOINTMENT",
    eventType: "dash_appointment_added",
    entityType: "appointment",
    entityId: "dash_anyone",
    staffId: "anyone",
    staffName: "Anyone",
    staffRecords: [
      { id: "staff-1", active: true },
      { id: "staff-2", active: true },
      { id: "retired", active: false },
      { id: "anyone", active: true }
    ]
  });
  assert.deepEqual(message.audienceStaffIds, ["staff-1", "staff-2"]);
  assert.deepEqual(message.importantStaffIds, ["staff-1", "staff-2"]);
  assert.equal(message.managerPriority, "key");
  assert.equal(message.staffDefaultPriority, "key");
});

test("monitor-only alerts are visible to all and Important only for the assigned technician", () => {
  const FieldValue = { serverTimestamp: () => "SERVER_TIME" };
  const Timestamp = { fromDate: date => ({ millis: date.getTime() }) };
  const staffRecords = [
    { id: "staff-1", name: "Tanya", active: true },
    { id: "staff-2", name: "Olha", active: true },
    { id: "retired", name: "Former", active: false },
    { id: "anyone", name: "Anyone", active: true }
  ];
  const detail = {
    dashBookingId: "dash-123",
    client: "Sofia",
    date: "2026-10-22",
    start: 12,
    staffName: "Tanya",
    service: "Spa Pedicure"
  };
  const assigned = buildDashMonitorMessageDoc({
    FieldValue,
    Timestamp,
    detail,
    localStaff: staffRecords[0],
    staffRecords,
    availability: { status: "available" }
  });
  assert.equal(assigned.visibleToManager, true);
  assert.equal(assigned.visibleToAllStaff, true);
  assert.deepEqual(assigned.audienceStaffIds, ["staff-1", "staff-2"]);
  assert.deepEqual(assigned.importantStaffIds, ["staff-1"]);
  assert.equal(assigned.staffDefaultPriority, "secondary");
  assert.match(assigned.dashImportReceiptId, /^dash_[a-f0-9]{8,40}$/);
  assert.equal(assigned.dashImportStatus, "pending");
  assert.doesNotMatch(assigned.body, /Please check your time availability/);
  assert.doesNotMatch(assigned.body, /Nothing was changed/);

  const anyone = buildDashMonitorMessageDoc({
    FieldValue,
    Timestamp,
    detail: { ...detail, dashBookingId: "dash-456", staffName: "Anyone" },
    localStaff: staffRecords[3],
    staffRecords
  });
  assert.equal(anyone.visibleToAllStaff, true);
  assert.deepEqual(anyone.audienceStaffIds, ["staff-1", "staff-2"]);
  assert.deepEqual(anyone.importantStaffIds, ["staff-1", "staff-2"]);
  assert.equal(anyone.staffDefaultPriority, "secondary");
  assert.doesNotMatch(buildDashMonitorMessage(detail), /Added to the calendar automatically/);
});

test("offers a draft for a free start and blocks it for off-work, busy, and exact matches", () => {
  const staff = { id: "olena", name: "Olena" };
  const detail = { date: "2026-12-05", start: 12, duration: 6, staffName: "Olena",
    client: "Test Client", service: "Manicure", dashBookingId: "dash-test" };
  const other = { id: "other", date: detail.date, staffId: staff.id,
    start: 12, duration: 3, client: "Other Client", note: "Pedicure" };
  const cases = [
    [[], [], "available", ""],
    [[], [{ date: detail.date, staffId: staff.id, allDay: true }], "off", "Technician is off work at this time."],
    [[other], [{ date: detail.date, staffId: staff.id, start: 12, end: 16 }], "off", "Technician is off work at this time."],
    [[other], [], "busy", "Technician is busy."],
    [[{ ...other, start: 15 }], [], "insufficient", "Possibly not enough time for the service."],
    [[], [{ date: detail.date, staffId: staff.id, start: 15, end: 30 }], "insufficient", "Possibly not enough time for the service."],
    [[{ ...other, client: detail.client, note: detail.service }], [], "matched_existing", "Already in Calendar."]
  ];
  for (const [appointments, offWork, expected, copy] of cases) {
    const availability = classifyDashMonitorAvailability(detail, staff, appointments, offWork);
    assert.equal(availability.status, expected);
    const message = buildDashMonitorMessageDoc({
      FieldValue: { serverTimestamp: () => "SERVER_TIME" },
      Timestamp: { fromDate: date => date.getTime() },
      detail, localStaff: staff, staffRecords: [staff], availability,
      possibleDuplicateWarning: "⚠️ POSSIBLE DUPLICATE BOOKING"
    });
    assert.equal(Boolean(message.dashImportReceiptId), ["available", "insufficient"].includes(expected));
    assert.equal(message.dashPossibleDuplicate, true);
    assert.ok(message.body.includes(copy));
  }
});

test("replaces a Dash monitor prompt with clear imported and conflict outcomes", () => {
  const detail = {
    client: "Sofia",
    date: "2026-10-22",
    start: 12,
    staffName: "Tanya"
  };
  const imported = buildDashMonitorOutcomeMessage(detail, "imported");
  assert.match(imported, /DASH BOOKING APPOINTMENT ADDED/);
  assert.match(imported, /Sofia was added to Calendar/);
  assert.match(imported, /Tap this message to open the appointment/);

  const conflict = buildDashMonitorOutcomeMessage(detail, "conflict");
  assert.match(buildDashMonitorOutcomeMessage(detail, "conflict", "off-work"),
    /Technician is off work at this time\./);
  assert.match(buildDashMonitorOutcomeMessage(detail, "conflict", "appointment"),
    /Technician is busy\. Contact the client/);
  assert.match(conflict, /NO AVAILABLE TIME/);
  assert.match(conflict, /Sofia was not added to Calendar/);
  assert.match(conflict, /There is no available time in Calendar for this appointment/);
  assert.match(conflict, /manager needs to contact the client and offer another time/);
  assert.doesNotMatch(conflict, /Tap this message/);
});

test("monitor-only draft uses the assigned technician procedure duration", () => {
  const detail = {
    dashBookingId: "dash-duration",
    client: "Sofia",
    date: "2026-10-22",
    start: 12,
    duration: 4,
    staffName: "Tanya",
    service: "Spa Pedicure with Gel Polish"
  };
  const staff = {
    id: "staff-1",
    bookingDurations: {
      pedicureNoColor: 5,
      pedicureGelPolish: 9
    }
  };
  const staffDraft = buildDashMonitorDetail(detail, staff);
  assert.equal(staffDraft.duration, 9);
  assert.equal(staffDraft.dashOriginalDuration, 4);
  assert.equal(buildDashMonitorDetail(detail, { id: "anyone" }).duration, 4);
});

test("Dash monitor skips past events and appends a nearby online match to a new booking", async () => {
  const today = dateKeyInTimeZone();
  const date = addDateKeyDays(today, 1);
  const writes = [];
  let commits = 0;
  const appointment = {
    source: "online_booking",
    client: "Jamie Example",
    date,
    start: 11,
    note: "Manicure"
  };
  const db = {
    collection(name) {
      const query = {
        orderBy: () => query,
        limit: () => query,
        where: () => query,
        get: async () => ({
          docs: name === "appointments" ? [{ id: "online-1", data: () => appointment }] : []
        }),
        doc: id => ({ name, id, get: async () => ({ exists: false }) })
      };
      return query;
    },
    batch: () => ({
      set: (ref, data) => writes.push({ ref, data }),
      commit: async () => { commits += 1; }
    })
  };
  const report = await processDashMonitorAlerts({
    db,
    FieldValue: { serverTimestamp: () => "SERVER_TIME" },
    Timestamp: { fromDate: date => ({ millis: date.getTime() }) },
    mappings: [],
    client: {
      readDashEvents: async ({ minDate }) => {
        assert.equal(minDate, today);
        return [{
          notificationKey: "old-1",
          kind: "canceled",
          detail: { dashBookingId: "dash-old", date: addDateKeyDays(today, -1) }
        }, {
        notificationKey: "new-1",
        kind: "created",
        detail: {
          dashBookingId: "dash-123",
          client: "Jamie Example",
          staffName: "Anyone",
          date,
          start: 12,
          service: "Manicure"
        }
        }];
      }
    }
  });
  assert.equal(report.alerted, 1);
  assert.equal(report.scanned, 1);
  assert.equal(commits, 1);
  const message = writes.find(({ ref }) => ref.name === "staffMessages");
  assert.match(message.data.body, /POSSIBLE DUPLICATE BOOKING/);
  assert.match(message.data.body, /through Online Booking/);
});

test("Dash monitor messages append the approved possible duplicate warning", () => {
  const warning = [
    "⚠️ POSSIBLE DUPLICATE BOOKING",
    "A client with the same or a similar name may already have a similar appointment on Friday, November 27 at 1:45 PM through Online Booking."
  ].join("\n");
  const message = buildDashMonitorMessage({
    client: "Joanne Page",
    date: "2026-11-29",
    start: 24,
    staffName: "Anna",
    service: "Manicure"
  }, warning);
  assert.match(message, /POSSIBLE DUPLICATE BOOKING/);
  assert.match(message, /through Online Booking/);
  assert.doesNotMatch(message, /Please check whether|Please review/i);
});

test("uses distinct titles for ongoing Dash cancellation and reschedule events", () => {
  const FieldValue = { serverTimestamp: () => "SERVER_TIME" };
  const Timestamp = { fromDate: date => ({ millis: date.getTime() }) };
  const base = {
    FieldValue,
    Timestamp,
    message: "Dash event",
    entityType: "appointment",
    entityId: "dash_123",
    staffId: "staff-1",
    staffName: "Tanya",
    staffRecords: [{ id: "staff-1", active: true }]
  };
  assert.equal(buildDashMessageDoc({
    ...base,
    eventType: "dash_appointment_canceled"
  }).title, "Dash Booking canceled");
  assert.equal(buildDashMessageDoc({
    ...base,
    eventType: "dash_appointment_rescheduled"
  }).title, "Dash Booking rescheduled");
  assert.equal(buildDashMessageDoc({
    ...base,
    eventType: "dash_appointment_time_mismatch",
    conflict: true
  }).title, "Dash Booking time mismatch");
});

test("warns about a shorter Calendar interval without instructing the bridge to edit Dash", () => {
  const message = buildDashOutboundMismatchMessage({
    client: "Prit",
    date: "2026-09-28",
    start: 30,
    duration: 10,
    dashOriginDate: "2026-09-28",
    dashOriginStart: 30,
    dashOriginDuration: 12,
    dashOriginStaffName: "Olha"
  }, { name: "Olha" }, "dash-origin-shorter");

  assert.match(message, /DASH BOOKING TIME MISMATCH/);
  assert.match(message, /Calendar: 2026-09-28, 15:30-18:00/);
  assert.match(message, /Dash Booking: 2026-09-28, 15:30-18:30/);
  assert.match(message, /Dash Booking was not changed/);
  assert.doesNotMatch(message, /updated automatically|shorten/i);
});

test("builds a phone-free Dash activity log entry", () => {
  const FieldValue = { serverTimestamp: () => "SERVER_TIME" };
  const entry = buildDashActivityLogDoc({
    FieldValue,
    detail: {
      date: "2026-10-03",
      client: "Sample Client",
      service: "Pedicure"
    },
    eventType: "dash_appointment_added",
    entityType: "appointment",
    entityId: "dash_123",
    staffId: "staff-1",
    message: "DASH BOOKING APPOINTMENT",
    actionDate: "2026-11-05"
  });

  assert.equal(entry.actorLabel, "DashBooking");
  assert.equal(entry.logDate, "2026-11-05");
  assert.equal(entry.hasPrivateContact, false);
  assert.equal(Object.hasOwn(entry, "phone"), false);
});

test("attributes a user-requested Dash import while keeping Dash as its source key by default elsewhere", () => {
  const FieldValue = { serverTimestamp: () => "SERVER_TIME" };
  const entry = buildDashActivityLogDoc({
    FieldValue,
    detail: {
      date: "2026-10-26",
      client: "Sample Client",
      service: "Manicure"
    },
    eventType: "dash_appointment_added",
    entityType: "appointment",
    entityId: "dash_456",
    staffId: "staff-2",
    message: "DASH BOOKING APPOINTMENT",
    actorLabel: "Natalia",
    actorKey: "staff-2"
  });

  assert.equal(entry.actorLabel, "Natalia");
  assert.equal(entry.actorKey, "staff-2");
});
