"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { getPhotoRetentionDeadlineMs } = require("./booking-management");

const calendar = path.join(__dirname, "../../salon-calendar");
const html = fs.readFileSync(path.join(calendar, "index.html"), "utf8");

test("camera opens a blocking dialog and leaves the appointment open on close", async () => {
  const nodes = new Map();
  const locked = new Set();
  const token = "sample_photo_token_12345678";
  let requested;
  let now = Date.UTC(2027, 2, 14, 14);
  function makeNode() {
    return {
      children: [],
      events: {},
      open: false,
      get childElementCount() { return this.children.length; },
      replaceChildren() { this.children = []; },
      append(node) { this.children.push(node); },
      addEventListener(name, callback) { this.events[name] = callback; },
      showModal() { this.open = true; },
      close() { this.open = false; this.events.close(); }
    };
  }
  const context = vm.createContext({
    document: {
      body: { classList: { add: value => locked.add(value), remove: value => locked.delete(value) } },
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, makeNode());
        return nodes.get(id);
      },
      createElement: makeNode
    },
    Date: class extends Date { static now() { return now; } },
    setTimeout: () => 1,
    clearTimeout: () => {},
    async getOnlineBookingPhotos({ token: actual }) {
      requested = actual;
      return { data: { expiresAtMillis: deadline, photos: [{ dataUrl: "data:image/png;base64,AA==" }] } };
    }
  });
  const appointment = { photoReviewToken: token, date: "2027-03-14", start: 24 };
  const deadline = getPhotoRetentionDeadlineMs(appointment);
  const script = html.slice(html.indexOf("const appointmentPhotoButton"), html.indexOf("function updateClientHistoryLink"));
  vm.runInContext(script, context);
  const camera = nodes.get("appointmentPhotoButton");
  const dialog = nodes.get("appointmentPhotoDialog");
  const images = nodes.get("appointmentPhotoImages");
  context.updateAppointmentPhotoButton({}, true);
  assert.equal(camera.hidden, true);
  context.updateAppointmentPhotoButton(appointment, false);
  assert.equal(camera.hidden, true);
  context.updateAppointmentPhotoButton(appointment, true);
  assert.equal(camera.hidden, false);
  await camera.events.click();
  assert.equal(requested, token);
  assert.equal(dialog.open, true);
  assert.equal(images.childElementCount, 1);
  assert.equal(locked.has("appointment-photo-open"), true);
  nodes.get("closeAppointmentPhoto").events.click();
  assert.equal(dialog.open, false);
  assert.equal(camera.hidden, false);
  assert.equal(images.childElementCount, 0);
  assert.equal(locked.size, 0);
  now = deadline;
  context.updateAppointmentPhotoButton(appointment, true);
  assert.equal(camera.hidden, true);
});

test("both Messenger photo page variants still call the shared photo function", () => {
  for (const page of ["booking-photo.html", "booking-public/booking-photo.html"]) {
    const source = fs.readFileSync(path.join(calendar, page), "utf8");
    assert.match(source, /getOnlineBookingPhotos\(\{ token \}\)/);
    assert.match(source, /watchPhotoExpiration\(result\.data\?\.expiresAtMillis\)/);
    assert.doesNotMatch(source, /24 hours/);
  }
});
