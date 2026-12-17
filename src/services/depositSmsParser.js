function parseDate(day, month, year, hour, minute, second = 0) {
  let fullYear = Number(year);
  if (String(year).length === 2) fullYear += fullYear < 70 ? 2000 : 1900;
  const values = [Number(day), Number(month), fullYear, Number(hour), Number(minute), Number(second)];
  const [d, m, y, h, min, sec] = values;
  if (m < 1 || m > 12 || d < 1 || h < 0 || h > 23 || min < 0 || min > 59 || sec < 0 || sec > 59) return null;
  const timestamp = Date.UTC(y, m - 1, d, h - 3, min, sec);
  const check = new Date(timestamp + 3 * 60 * 60 * 1000);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 ||
      check.getUTCDate() !== d || check.getUTCHours() !== h ||
      check.getUTCMinutes() !== min || check.getUTCSeconds() !== sec) return null;
  return timestamp;
}

function normalizeText(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function parseTelebirr(text) {
  if (!text.includes("ተቀብለ")) return null;
  if (/ልከዋል|ልከሃል|ከፍለዋል/.test(text)) return null;
  const match = text.match(/ከ\s*(.+?)\s*\(([^)]+)\)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*ብር\s*በ\s*(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  const idMatch = text.match(/ቁጥርዎ\s*([A-Z0-9]{8,24})/i);
  if (!match || !idMatch) return null;
  const amount = Number(match[3].replace(/,/g, ""));
  const transactionTime = parseDate(match[4], match[5], match[6], match[7], match[8], match[9] || 0);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000 || !transactionTime) return null;
  return {
    provider: "Telebirr",
    transactionId: idMatch[1].toUpperCase(),
    amount,
    transactionTime,
    senderName: normalizeText(match[1]),
    senderPhone: normalizeText(match[2]),
    receiptPhone: null
  };
}

function parseCbeBirr(text) {
  if (!/you received/i.test(text) || !/your cbe birr account balance/i.test(text)) return null;
  if (/you sent|you transferred|sent successfully/i.test(text)) return null;
  const match = text.match(/you received\s+([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*br\.?\s+from\s+([0-9]{8,15})\s*-\s*(.+?)\s+on\s+(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})\s+(\d{1,2}):(\d{2})/i);
  const idMatch = text.match(/txn\s*id\s*[:#]?\s*([A-Z0-9]{8,24})/i);
  if (!match || !idMatch) return null;
  const amount = Number(match[1].replace(/,/g, ""));
  const transactionTime = parseDate(match[4], match[5], match[6], match[7], match[8]);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000 || !transactionTime) return null;
  let receiptPhone = null;
  const urlMatch = text.match(/[?&]PH=([0-9]{8,15})/i);
  if (urlMatch) receiptPhone = urlMatch[1];
  return {
    provider: "CBE Birr",
    transactionId: idMatch[1].toUpperCase(),
    amount,
    transactionTime,
    senderName: normalizeText(match[3]),
    senderPhone: match[2],
    receiptPhone
  };
}

function parseIncomingPaymentSms(message, expectedProvider) {
  const text = String(message || "").trim();
  if (!text || text.length > 5000) return null;
  let parsed = null;
  if (/you received/i.test(text) || /cbe birr account balance/i.test(text)) {
    parsed = parseCbeBirr(text);
  } else if (/ተቀብለ/.test(text) || /የሂሳብ\s*እንቅስቃሴ/.test(text)) {
    parsed = parseTelebirr(text);
  }
  if (!parsed) return null;
  if (expectedProvider && parsed.provider !== expectedProvider) return null;
  return parsed;
}


function parsePlayerConfirmationSms(message, expectedProvider) {
  const text = String(message || "").trim();
  if (!text || text.length > 5000 ||
      (expectedProvider !== "CBE Birr" && expectedProvider !== "Telebirr")) return null;

  // Player input may be only the transaction ID or the complete SMS.
  // Extract candidate IDs only; Firebase incoming-payment records are authoritative.
  const candidates = new Set();
  const idPatterns = [
    /(?:txn|transaction)\s*(?:id|no\.?|number|reference)\s*[:#：-]?\s*([A-Z0-9]{8,24})/gi,
    /(?:reference|receipt)\s*(?:id|no\.?|number)?\s*[:#：-]?\s*([A-Z0-9]{8,24})/gi,
    /(?:ቁጥርዎ|በደረሰኝ\s*ቁጥር|የግብይት\s*ቁጥር|የሂሳብ\s*እንቅስቃሴ\s*ቁጥር)\s*[:：#-]?\s*([A-Z0-9]{8,24})/gi
  ];

  if (/^[A-Z0-9]{8,24}$/i.test(text)) {
    candidates.add(text.toUpperCase());
  } else {
    for (const pattern of idPatterns) {
      for (const match of text.matchAll(pattern)) candidates.add(match[1].toUpperCase());
    }
    // Fallback for SMS wording that labels the reference differently.
    // Candidate tokens are accepted only if they resolve to a matching Firebase record.
    for (const match of text.matchAll(/\b[A-Z0-9]{8,24}\b/gi)) {
      candidates.add(match[0].toUpperCase());
      if (candidates.size >= 30) break;
    }
  }

  if (!candidates.size) return null;
  return { provider: expectedProvider, transactionIds: [...candidates] };
}
module.exports = { parseIncomingPaymentSms, parsePlayerConfirmationSms };
