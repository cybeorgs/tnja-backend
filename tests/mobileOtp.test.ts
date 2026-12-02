// Mobile OTP: our own code, delivered by the Dreams Technology SMS gateway (config/sms.ts),
// checked from a signed token like the email OTP. The gateway is mocked: no SMS is ever sent.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.JWT_SECRET ||= "test-secret-for-mobile-otp";
const SMS_ENV = {
  SMS_API_KEY: "test-key",
  SMS_SENDER_ID: "TNJAOT",
  SMS_OTP_TEMPLATE_ID: "1007000000000000001",
  SMS_OTP_MESSAGE: "{otp} is your OTP for TNJA verification. - TNJA",
};
Object.assign(process.env, SMS_ENV);

const otpHelper = await import("../src/helpers/otpVerification.helper.ts");
const sms = await import("../src/config/sms.ts");

const realFetch = globalThis.fetch;
function mockGateway(body: string, status = 200) {
  const requests: URL[] = [];
  globalThis.fetch = (async (input: string | URL) => {
    requests.push(new URL(String(input)));
    return new Response(body, { status });
  }) as typeof fetch;
  return requests;
}
test.afterEach(() => {
  globalThis.fetch = realFetch;
  Object.assign(process.env, SMS_ENV);
});

test("a mobile OTP checks out once, for the number it was sent to", () => {
  const { otp, token } = otpHelper.createOtp("mobile", "9876543210");
  assert.match(otp, /^\d{6}$/);
  assert.equal(otpHelper.checkOtp("mobile", token, "9123456789", otp), "OTP has expired. Please click Resend OTP.", "other number");
  assert.equal(otpHelper.checkOtp("email", token, "9876543210", otp), "OTP has expired. Please click Resend OTP.", "other channel");
  assert.equal(otpHelper.checkOtp("mobile", token, "9876543210", otp), null);
  assert.equal(otpHelper.checkOtp("mobile", token, "9876543210", otp), "Too many incorrect attempts. Please click Resend OTP.", "single use");
});

test("five wrong codes lock the OTP", () => {
  const { otp, token } = otpHelper.createOtp("mobile", "9876543210");
  const wrong = otp === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) assert.equal(otpHelper.checkOtp("mobile", token, "9876543210", wrong), "Incorrect OTP. Please check and try again.");
  assert.equal(otpHelper.checkOtp("mobile", token, "9876543210", otp), "Too many incorrect attempts. Please click Resend OTP.");
});

test("the OTP SMS uses the DLT template text, sender ID and template ID", async () => {
  const requests = mockGateway('{"status":"Success","code":"011","description":"Message submitted successfully","data":{"totnumber":"1"}}');
  await sms.sendOtpSms("9876543210", "482913");
  assert.equal(requests.length, 1);
  const q = requests[0]!.searchParams;
  assert.equal(requests[0]!.origin + requests[0]!.pathname, "http://app.mydreamstechnology.in/vb/apikey.php");
  assert.equal(q.get("apikey"), "test-key");
  assert.equal(q.get("senderid"), "TNJAOT");
  assert.equal(q.get("number"), "9876543210");
  assert.equal(q.get("message"), "482913 is your OTP for TNJA verification. - TNJA");
  assert.equal(q.get("templateid"), "1007000000000000001");
  assert.equal(q.get("format"), "json");
});

test("a gateway refusal becomes an SmsError with the gateway's code (and no API key)", async () => {
  mockGateway('\n\n{"status":"false","code":"008","description":"You have insufficient credit!"}');
  await assert.rejects(sms.sendOtpSms("9876543210", "123456"), (err: Error & { code?: string }) => {
    assert.equal(err.name, "SmsError");
    assert.equal(err.code, "008");
    assert.match(err.message, /insufficient credit/);
    assert.doesNotMatch(err.message, /test-key/);
    return true;
  });
});

test("mobile verification is off until the key, sender ID and OTP template text are all set", () => {
  assert.equal(sms.isSmsConfigured(), true);
  process.env.SMS_SENDER_ID = "";
  assert.equal(sms.isSmsConfigured(), false);
  process.env.SMS_SENDER_ID = "TNJAOT";
  process.env.SMS_OTP_MESSAGE = "Your OTP is ready"; // no {otp} placeholder
  assert.equal(sms.isSmsConfigured(), false);
});
