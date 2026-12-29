import { describe, expect, it, vi } from "vitest";
import { friendlyOtpError } from "./supabase-auth";

describe("friendlyOtpError", () => {
  it("hides SMS provider details from the customer", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { message } = friendlyOtpError({
      message:
        "Error sending confirmation OTP to provider: Authenticate https://www.twilio.com/docs/errors/20003",
    });
    expect(message).not.toMatch(/twilio|provider/i);
    expect(message).toMatch(/Google/);
  });

  it("explains rate limits and keeps other messages", () => {
    expect(friendlyOtpError({ code: "over_sms_send_rate_limit", message: "x" }).message).toMatch(
      /Wait/,
    );
    expect(friendlyOtpError({ message: "Invalid phone number" }).message).toBe(
      "Invalid phone number",
    );
  });
});
