// Header text for the "Invitation report" PDF.
// The contact person's name and phone come from .env (REPORT_CONTACT_NAME, REPORT_CONTACT_PHONE)
// so they are not stored in the public git repository.
"use strict";

const TEAL = "#0b7a6e", INK = "#0f2a2a", MUTED = "#546b69";

function reportIntro({ count, generated }) {
  const name = (process.env.REPORT_CONTACT_NAME || "").trim();
  const phone = (process.env.REPORT_CONTACT_PHONE || "").trim();
  const items = [
    { band: TEAL, text: "INVITATION: OCCUPATIONAL HEALTH SCREENING – WORLD RECORD ATTEMPT!", size: 15, bold: true, align: "center" },
    { gap: 12, size: 10.5, text: "You are cordially invited to participate in the Occupational Health Screening World Record Attempt, in collaboration with RTA and Aster Hospital." },
    { gap: 6, size: 10.5, label: "Date:", text: "December 5, 2026 (Saturday)" },
    { size: 10.5, label: "Time:", text: "8:00 AM – 12:00 PM" },
    { gap: 4, size: 10.5, text: "Be part of this special event and help us make history!" },
    { gap: 10, size: 11, bold: true, color: TEAL, text: "CERTIFICATE OF PARTICIPATION" },
    { size: 10.5, text: "Aster Hospital will provide certificates to everyone who attends and participates on the day." },
    { gap: 10, size: 11, bold: true, color: TEAL, text: "REGISTRATION" },
    { size: 10.5, text: "If you are interested in participating, kindly send the following details: 1. Full Name, 2. Contact Number." },
  ];
  if (name || phone) items.push({ size: 10.5, label: "Please send your details directly to:", text: [name, phone].filter(Boolean).join(", ") });
  items.push(
    { gap: 4, size: 10.5, text: "Your participation and support will make a difference!" },
    { gap: 10, size: 12, bold: true, color: TEAL, align: "center", text: "TOGETHER, LET'S MAKE HISTORY!" },
    { gap: 16, size: 12, bold: true, color: INK, text: `Registered participants (${count})` },
    { size: 8.5, color: MUTED, text: `Generated ${generated}` },
  );
  return items;
}

module.exports = { reportIntro };
