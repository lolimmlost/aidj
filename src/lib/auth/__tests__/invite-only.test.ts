import { describe, expect, it } from "vitest";
import { inviteOnlyEnabled, mayCreateAccount } from "../invite-only";

const on = { INVITE_ONLY: "true", INVITE_EMAILS: "Friend@Example.com, other@example.com\nthird@example.com" };

describe("invite-only sign-up", () => {
  it("is off unless INVITE_ONLY is set to a true value", () => {
    expect(inviteOnlyEnabled({})).toBe(false);
    expect(inviteOnlyEnabled({ INVITE_ONLY: "false" })).toBe(false);
    expect(inviteOnlyEnabled({ INVITE_ONLY: " TRUE " })).toBe(true);
    expect(mayCreateAccount("anyone@example.com", {})).toBe(true);
  });

  it("only lets invited emails create an account, case-insensitively", () => {
    expect(mayCreateAccount("friend@example.com", on)).toBe(true);
    expect(mayCreateAccount(" THIRD@example.com ", on)).toBe(true);
    expect(mayCreateAccount("stranger@example.com", on)).toBe(false);
    expect(mayCreateAccount("", on)).toBe(false);
    expect(mayCreateAccount(undefined, on)).toBe(false);
  });

  it("blocks everyone when the list is empty", () => {
    expect(mayCreateAccount("friend@example.com", { INVITE_ONLY: "1" })).toBe(false);
  });

  it("never blocks an admin creating a user", () => {
    expect(mayCreateAccount("stranger@example.com", on, "/admin/create-user")).toBe(true);
    expect(mayCreateAccount("stranger@example.com", on, "/sign-up/email")).toBe(false);
  });
});
