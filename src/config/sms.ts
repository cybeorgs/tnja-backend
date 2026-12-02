// SMS through Dreams Technology (app.mydreamstechnology.in), used for mobile number OTPs.
// We generate and check the OTP ourselves (see otpVerification.helper); this only delivers the text.
//
// India's DLT rules: the sender ID and the exact message text must be registered on DLT, and the
// message must match the registered template character for character (only the {otp} variable changes).
// Missing settings disable mobile verification only; nothing else fails at startup.
//
//   SMS_API_KEY          API key from the Dreams panel (Manage API-Key, Transactional route)
//   SMS_SENDER_ID        6-character DLT-approved sender ID (header), e.g. TNJAOT
//   SMS_OTP_TEMPLATE_ID  DLT template ID of the OTP message
//   SMS_OTP_MESSAGE      the registered template text, with {otp} where the code goes, e.g.
//                        "{otp} is your OTP for TNJA registration. It is valid for 10 minutes. - TNJA"
//   SMS_API_URL          optional; defaults to the Dreams send API below

const DEFAULT_API_URL = "http://app.mydreamstechnology.in/vb/apikey.php";
const REQUEST_TIMEOUT_MS = 20_000;

function getConfig() {
  const apiKey = process.env.SMS_API_KEY?.trim();
  const senderId = process.env.SMS_SENDER_ID?.trim();
  const otpMessage = process.env.SMS_OTP_MESSAGE?.trim();
  if (!apiKey || !senderId || !otpMessage || !otpMessage.includes("{otp}")) return null;
  return {
    apiKey,
    senderId,
    otpMessage,
    otpTemplateId: process.env.SMS_OTP_TEMPLATE_ID?.trim() || undefined,
    apiUrl: process.env.SMS_API_URL?.trim() || DEFAULT_API_URL,
  };
}

export function isSmsConfigured(): boolean {
  return getConfig() !== null;
}

/** The gateway's own error, e.g. code "008" (insufficient credit). Safe to log; never contains the API key. */
export class SmsError extends Error {
  constructor(readonly code: string | undefined, message: string) {
    super(message);
    this.name = "SmsError";
  }
}

/** Sends one SMS to a 10-digit Indian mobile number. Throws SmsError if the gateway doesn't accept it. */
async function sendSms(mobileNumber: string, message: string, templateId?: string): Promise<void> {
  const config = getConfig();
  if (!config) throw new SmsError(undefined, "[SMS] not configured (SMS_API_KEY / SMS_SENDER_ID / SMS_OTP_MESSAGE)");

  const params = new URLSearchParams({
    apikey: config.apiKey,
    senderid: config.senderId,
    number: mobileNumber,
    message,
    format: "json",
  });
  if (templateId) params.set("templateid", templateId);

  let res: Response;
  try {
    res = await fetch(`${config.apiUrl}?${params}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    // Never log the URL: it carries the API key.
    throw new SmsError(undefined, `[SMS] gateway unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  const text = await res.text();
  let json: { status?: string; code?: string; description?: string } = {};
  try {
    json = JSON.parse(text.trim());
  } catch {
    throw new SmsError(undefined, `[SMS] unexpected gateway response (HTTP ${res.status})`);
  }
  // "011" = Message submitted successfully
  if (json.code !== "011") {
    throw new SmsError(json.code, `[SMS] ${json.code ?? res.status}: ${json.description ?? "message not accepted"}`);
  }
}

/** Sends a verification code using the registered OTP template. */
export async function sendOtpSms(mobileNumber: string, otp: string): Promise<void> {
  const config = getConfig();
  if (!config) throw new SmsError(undefined, "[SMS] not configured");
  await sendSms(mobileNumber, config.otpMessage.replace("{otp}", otp), config.otpTemplateId);
}
