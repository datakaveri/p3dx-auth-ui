// Same helpers as InfraPolicyForm.jsx (gov_layer derives the same provider id).
export function slugify(s) {
  return String(s || "unknown").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}

// infra-<YYYYMMDD>-<8-char base36>
export function generateInfraId() {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const limit = 256 - (256 % alphabet.length);
  let suffix = "";
  const buf = new Uint8Array(1);
  while (suffix.length < 8) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) suffix += alphabet[buf[0] % alphabet.length];
  }
  return `infra-${datePart}-${suffix}`;
}
