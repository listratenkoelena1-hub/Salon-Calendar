"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  appointmentToDashBlock,
  buildCanonicalBlockKey,
  buildDashAppointment,
  buildDashStaffMessage,
  dashOriginAppointmentToDashTailBlock,
  findDashRequestConflict,
  getDashRequestDocumentId,
  offWorkToDashBlock,
  parseDashAppointmentDetail,
  parseDashNotification,
  planQueueOperation,
  resolveDashStaff,
  resolveLocalStaffForDashName
} = require("./dash-sync-core");

test("maps calendar aliases to the exact Dash staff identity", () => {
  const tanya = resolveDashStaff({ id: "staff-t", name: "Татьяна" });
  assert.equal(tanya.ok, true);
  assert.equal(tanya.dashName, "Tanya");
  assert.equal(tanya.dashStaffId, "6ab3f3488ecf50d467bc87d3");

  const anyone = resolveDashStaff({ id: "anyone", name: "Anyone" });
  assert.equal(anyone.ok, true);
  assert.equal(anyone.dashName, "Anystaff Is Okay :)");

  const sadaf = resolveDashStaff({ id: "staff-s", name: "Sadaf" });
  assert.equal(sadaf.ok, false);
  assert.equal(sadaf.reason, "unmapped-staff");
});

test("an explicit mapping overrides the built-in directory", () => {
  const mapped = resolveDashStaff(
    { id: "local-1", name: "Custom" },
    { "local-1": { dashName: "Custom Dash", dashStaffId: "dash-123" } }
  );
  assert.deepEqual(mapped, {
    ok: true,
    dashName: "Custom Dash",
    dashStaffId: "dash-123",
    source: "override"
  });
});

test("links a new Dash technician to one active Calendar technician with the same name", () => {
  const anna = resolveLocalStaffForDashName([
    { id: "local-anna", name: "Anna", active: true },
    { id: "inactive-anna", name: "Anna", active: false },
    { id: "local-cindy", name: "Cindy", active: true }
  ], "Anna");

  assert.equal(anna.id, "local-anna");
  assert.equal(resolveLocalStaffForDashName([
    { id: "anna-1", name: "Anna", active: true },
    { id: "anna-2", displayName: "anna", active: true }
  ], "Anna"), null);
});

test("builds an appointment block and clips it to Dash business hours", () => {
  const result = appointmentToDashBlock({
    id: "appt-1",
    date: "2026-10-01",
    staffId: "staff-c",
    start: 6,
    duration: 6,
    canceled: false,
    noShow: false
  }, { id: "staff-c", name: "Cindy" });

  assert.equal(result.ok, true);
  assert.equal(result.block.start, "10:00");
  assert.equal(result.block.end, "11:00");
  assert.equal(result.block.description, "Rose Calendar | appt:appt-1");
  assert.match(result.block.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(result.block.durationMinutes, 60);
  assert.equal(
    result.block.canonicalKey,
    buildCanonicalBlockKey({
      date: "2026-10-01",
      start: "10:00",
      end: "11:00",
      dashStaffId: result.block.dashStaffId
    })
  );
});

test("does not block canceled, pending, unlinked Dash-origin, or out-of-hours appointments", () => {
  const staff = { id: "staff-c", name: "Cindy" };
  const base = {
    id: "appt-2",
    date: "2026-10-01",
    staffId: staff.id,
    start: 8,
    duration: 4
  };
  assert.equal(appointmentToDashBlock({ ...base, canceled: true }, staff).reason, "inactive-appointment");
  assert.equal(appointmentToDashBlock({ ...base, type: "online_booking_request", status: "request" }, staff).reason, "pending-online-request");
  assert.equal(appointmentToDashBlock({ ...base, source: "dash_booking" }, staff).reason, "dash-origin-unlinked");
  assert.equal(appointmentToDashBlock({ ...base, start: 48 }, staff).reason, "outside-dash-hours");
  assert.equal(appointmentToDashBlock({ ...base, start: -1 }, staff).reason, "unspecified-start");
});

test("creates only the extra tail when a Dash-origin appointment is longer in Rose", () => {
  const appointment = {
    id: "dash-local-1",
    date: "2026-09-28",
    staffId: "staff-o",
    start: 30,
    duration: 14,
    source: "dash_booking",
    dashBookingId: "dash-1",
    dashOriginDate: "2026-09-28",
    dashOriginStart: 30,
    dashOriginDuration: 12,
    dashOriginStaffName: "Olha"
  };
  const result = dashOriginAppointmentToDashTailBlock(
    appointment,
    { id: "staff-o", name: "Olha" }
  );

  assert.equal(result.ok, true);
  assert.equal(result.block.start, "18:30");
  assert.equal(result.block.end, "19:00");
  assert.equal(result.block.description, "Rose Calendar | appt-tail:dash-local-1");
  assert.equal(appointmentToDashBlock(appointment, { id: "staff-o", name: "Olha" }).ok, true);
});

test("reports shorter or moved Dash-origin appointments instead of blocking over them", () => {
  const base = {
    id: "dash-local-2",
    date: "2026-09-28",
    staffId: "staff-o",
    start: 30,
    duration: 10,
    source: "dash_booking",
    dashBookingId: "dash-2",
    dashOriginDate: "2026-09-28",
    dashOriginStart: 30,
    dashOriginDuration: 12,
    dashOriginStaffName: "Olha"
  };
  const staff = { id: "staff-o", name: "Olha" };
  assert.equal(appointmentToDashBlock(base, staff).reason, "dash-origin-shorter");
  assert.equal(appointmentToDashBlock({ ...base, start: 31 }, staff).reason, "dash-origin-placement-changed");
});

test("maps an all-day off-work record to the Dash 10 AM-8 PM window", () => {
  const result = offWorkToDashBlock({
    id: "off-1",
    date: "2026-10-01",
    staffId: "staff-o",
    allDay: true
  }, { id: "staff-o", name: "Olha" });

  assert.equal(result.ok, true);
  assert.equal(result.block.start, "10:00");
  assert.equal(result.block.end, "20:00");
  assert.equal(result.block.description, "Rose Calendar | off:off-1");
});

test("queue planner is idempotent and requests deletion only for linked blocks", () => {
  const desired = appointmentToDashBlock({
    id: "appt-3",
    date: "2026-10-01",
    staffId: "staff-l",
    start: 8,
    duration: 4
  }, { id: "staff-l", name: "Lan" });

  assert.equal(planQueueOperation({ desiredResult: desired }).action, "upsert");
  assert.equal(planQueueOperation({
    desiredResult: desired,
    existingLink: { fingerprint: desired.block.fingerprint }
  }).action, "noop");
  assert.equal(planQueueOperation({
    desiredResult: { ok: false, reason: "inactive-appointment" },
    existingLink: { dashBlockId: "dash-block-1" }
  }).action, "delete");
  assert.equal(planQueueOperation({
    desiredResult: { ok: false, reason: "inactive-appointment" },
    existingLink: null
  }).action, "noop");
});

test("parses created, canceled, and rescheduled Dash appointment notifications", () => {
  const parsed = parseDashNotification({
    title: "New Dash Booking Appointment",
    description: "Sample Client has booked an appointment on 2026-10-03 at 14:15",
    observedLabel: "2 minutes ago"
  });
  assert.equal(parsed.client, "Sample Client");
  assert.equal(parsed.kind, "created");
  assert.equal(parsed.date, "2026-10-03");
  assert.equal(parsed.time, "14:15");
  assert.match(parsed.receiptKey, /^[a-f0-9]{64}$/);
  assert.equal(parseDashNotification({
    title: "Appointment Canceled",
    description: "Sample Client has canceled the appointment on 2026-10-03"
  }).kind, "canceled");
  assert.equal(parseDashNotification({
    title: "Appointment Rescheduled",
    description: "Sample Client has rescheduled the appointment to 2026-10-04"
  }).kind, "rescheduled");
});

test("parses the visible Dash appointment detail page", () => {
  const detail = parseDashAppointmentDetail({
    url: "https://www.partnersdash.com/appointments/view?aid=dash-aid-123",
    clientUrl: "/clients/details?cid=dash-client-789",
    text: [
      "Appointment Details",
      "Search Client",
      "Sample Client",
      "New Client Life time: 10 pts",
      "Friday, 25 Sep 2026",
      "Confirmed",
      "05:45 pm",
      "Gel Nails Extension - $ 75",
      "1h 30min - Cindy",
      "Dash Booking"
    ].join("\n")
  });

  assert.deepEqual(detail, {
    dashBookingId: "dash-aid-123",
    dashClientId: "dash-client-789",
    client: "Sample Client",
    date: "2026-09-25",
    start: 39,
    duration: 6,
    service: "Gel Nails Extension",
    staffName: "Cindy",
    sourceUrl: "https://www.partnersdash.com/appointments/view?aid=dash-aid-123",
    dashStatus: "confirmed",
    canceledByClient: false,
    cancellationReason: "",
    previousDate: "",
    previousTime: "",
    rescheduledDate: "",
    rescheduledTime: ""
  });
});

test("parses Dash cancellation and reschedule history from appointment details", () => {
  const detail = parseDashAppointmentDetail({
    url: "https://www.partnersdash.com/appointments/view?aid=dash-state",
    text: [
      "Appointment Details",
      "Search Client",
      "Sample Client",
      "Friday, 25 Sep 2026",
      "10:00 am",
      "Pedicure",
      "1h - Luba",
      "Canceled by Client",
      "Canceled reason: Schedule changed",
      "Rescheduled on Dash Booking: 2026-09-24 09:00 → 2026-09-25 10:00",
      "Dash Booking"
    ].join("\n")
  });

  assert.equal(detail.dashStatus, "canceled");
  assert.equal(detail.canceledByClient, true);
  assert.equal(detail.cancellationReason, "Schedule changed");
  assert.equal(detail.previousDate, "2026-09-24");
  assert.equal(detail.previousTime, "09:00");
  assert.equal(detail.rescheduledDate, "2026-09-25");
  assert.equal(detail.rescheduledTime, "10:00");
});

test("parses an exact-hour Dash duration without a zero-minute suffix", () => {
  const detail = parseDashAppointmentDetail({
    url: "https://www.partnersdash.com/appointments/view?aid=dash-hour-only",
    text: [
      "Appointment Details",
      "Search Client",
      "Sample Client",
      "Friday, 25 Sep 2026",
      "10:00 am",
      "Pedicure",
      "1h - Luba",
      "Dash Booking"
    ].join("\n")
  });

  assert.equal(detail.duration, 4);
  assert.equal(detail.staffName, "Luba");
});

test("parses the current View Appointment page with linked client and split staff line", () => {
  const detail = parseDashAppointmentDetail({
    url: "https://www.partnersdash.com/appointments/view?aid=current-dash-page",
    clientHint: "Sample Current Client",
    text: [
      "View Appointment",
      "Saturday, 26 Sep 2026",
      "Completed",
      "10:00 am",
      "House Special Spa Pedicure With Shellac",
      "1h -",
      "Lan",
      "Type:",
      "Dash Booking"
    ].join("\n")
  });

  assert.equal(detail.client, "Sample Current Client");
  assert.equal(detail.date, "2026-09-26");
  assert.equal(detail.start, 8);
  assert.equal(detail.duration, 4);
  assert.equal(detail.service, "House Special Spa Pedicure With Shellac");
  assert.equal(detail.staffName, "Lan");
});

test("parses the new detail layout with dot-separated duration and technician", () => {
  for (const durationLine of ["30min · Olena", "30min ·\nOlena", "30min\n·\nOlena"]) {
    const detail = parseDashAppointmentDetail({
      url: "https://www.partnersdash.com/appointments/view?aid=new-layout",
      clientHint: "Sample Client",
      text: ["View Appointment", "Saturday, 05 Dec 2026", "11:00 am – 11:30 am",
        "30min", "Dash Booking", "Confirmed", "SERVICES (1)", "11:00 am",
        "Manicure", durationLine, "Subtotal", "30min"].join("\n")
    });
    assert.equal(detail.staffName, "Olena");
    assert.equal(detail.date, "2026-12-05");
    assert.equal(detail.duration, 2);
    assert.equal(detail.service, "Manicure");
  }
});

test("sums every sequential service in one Dash appointment", () => {
  const detail = parseDashAppointmentDetail({
    url: "https://www.partnersdash.com/appointments/view?aid=multi-service",
    clientHint: "Sample Client",
    text: [
      "View Appointment",
      "Monday, 28 Sep 2026",
      "03:30 pm",
      "Refill Lashes",
      "1h 15min -",
      "Olha",
      "04:45 pm",
      "Eye brow Wax",
      "15min -",
      "Olha",
      "05:00 pm",
      "Nail Refill",
      "1h 30min -",
      "Olha",
      "Dash Booking"
    ].join("\n")
  });

  assert.equal(detail.start, 30);
  assert.equal(detail.duration, 12);
  assert.equal(detail.staffName, "Olha");
  assert.equal(detail.service, "Refill Lashes + Eye brow Wax + Nail Refill");
});

test("resolves the local technician and builds a confirmed Dash appointment", () => {
  const localStaff = resolveLocalStaffForDashName([
    { id: "local-tanya", name: "Tatyana" },
    { id: "local-cindy", name: "Cindy" }
  ], "Tanya");
  assert.equal(localStaff.id, "local-tanya");

  const detail = {
    dashBookingId: "dash-booking-42",
    client: "Sample Client",
    date: "2026-10-02",
    start: 12,
    duration: 6,
    service: "Refill",
    staffName: "Tanya"
  };
  const appointment = buildDashAppointment(detail, localStaff);
  assert.equal(appointment.type, "appointment");
  assert.equal(appointment.source, "dash_booking");
  assert.equal(appointment.staffId, "local-tanya");
  assert.equal(appointment.status, "confirmed");
  assert.equal(appointment.lastEditedBy, "DashBooking");
  assert.equal(appointment.lastAction, "dash_appointment_added");
  assert.equal(appointment.dashOriginDate, detail.date);
  assert.equal(appointment.dashOriginStart, detail.start);
  assert.equal(appointment.dashOriginDuration, detail.duration);
  assert.equal(appointment.dashOriginStaffName, detail.staffName);
  assert.equal(appointment.hasClientHistory, false);
  assert.match(getDashRequestDocumentId(detail.dashBookingId), /^dash_[a-f0-9]{40}$/);
});

test("marks a Dash appointment as history-capable when Dash exposes a stable client cid", () => {
  const appointment = buildDashAppointment({
    dashBookingId: "dash-booking-43",
    dashClientId: "dash-client-stable",
    client: "Sample Client",
    date: "2026-10-02",
    start: 12,
    duration: 4,
    service: "Pedicure",
    staffName: "Tanya"
  }, { id: "local-tanya", name: "Tanya" });

  assert.equal(appointment.hasPrivateContact, false);
  assert.equal(appointment.hasClientHistory, true);
  assert.equal(appointment.privacySchemaVersion, 1);
  assert.equal(Object.hasOwn(appointment, "dashClientId"), false);
});

test("keeps the original Dash duration when the Rose Calendar duration is longer", () => {
  const appointment = buildDashAppointment({
    dashBookingId: "dash-booking-duration",
    client: "Sample Client",
    date: "2026-10-02",
    start: 12,
    duration: 9,
    dashOriginalDuration: 6,
    service: "Pedicure",
    staffName: "Tanya"
  }, { id: "local-tanya", name: "Tanya" });

  assert.equal(appointment.duration, 9);
  assert.equal(appointment.dashOriginDuration, 6);
});

test("keeps original Dash provenance when staff edits the Calendar draft", () => {
  const appointment = buildDashAppointment({
    dashBookingId: "dash-booking-edited-draft",
    client: "Edited Client Name",
    date: "2026-10-04",
    start: 20,
    duration: 8,
    service: "Edited service details",
    staffName: "Natalia",
    dashOriginDate: "2026-10-03",
    dashOriginStart: 16,
    dashOriginDuration: 6,
    dashOriginStaffName: "Tanya"
  }, { id: "local-natalia", name: "Natalia" });

  assert.equal(appointment.source, "dash_booking");
  assert.equal(appointment.date, "2026-10-04");
  assert.equal(appointment.staffId, "local-natalia");
  assert.equal(appointment.start, 20);
  assert.equal(appointment.duration, 8);
  assert.equal(appointment.client, "Edited Client Name");
  assert.equal(appointment.note, "Edited service details");
  assert.equal(appointment.dashOriginDate, "2026-10-03");
  assert.equal(appointment.dashOriginStart, 16);
  assert.equal(appointment.dashOriginDuration, 6);
  assert.equal(appointment.dashOriginStaffName, "Tanya");
});

test("detects appointment and off-work conflicts for inbound Dash requests", () => {
  const detail = {
    dashBookingId: "dash-1",
    date: "2026-10-02",
    staffId: "staff-1",
    start: 12,
    duration: 4
  };
  assert.equal(findDashRequestConflict({
    detail,
    appointments: [{ id: "local-1", date: detail.date, staffId: detail.staffId, start: 14, duration: 4 }]
  }).reason, "appointment");
  assert.equal(findDashRequestConflict({
    detail,
    offWork: [{ id: "off-1", date: detail.date, staffId: detail.staffId, start: 10, end: 18 }]
  }).reason, "off-work");
  assert.deepEqual(findDashRequestConflict({ detail }), { conflict: false });
});

test("Dash addition credits the person who saved, not the assigned technician", () => {
  const message = buildDashStaffMessage({
    client: "Sample Client", staffName: "Iryna", date: "2027-01-06",
    start: 8, duration: 5, service: "Refill"
  }, { addedBy: "Manager" });
  assert.match(message, /booked with Iryna/);
  assert.match(message, /Added to Calendar by Manager\./);
  assert.doesNotMatch(message, /automatically/);
});

test("Dash conflicts clearly tell the manager to offer the client another time", () => {
  const message = buildDashStaffMessage({
    client: "Doris",
    staffName: "Olena",
    date: "2026-11-05",
    start: 8,
    duration: 8,
    service: "Gel Nails Extension"
  }, { conflict: { conflict: true, reason: "appointment" } });
  assert.match(message, /There is no available time in Calendar for this appointment/);
  assert.match(message, /manager needs to contact the client and offer another time/);
  assert.doesNotMatch(message, /resolve the conflict/);
});
