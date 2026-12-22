import { describe, expect, it } from "vitest";
import { buildServerInfo, SERVER_INFO_API_VERSION } from "../server-info";

const build = { version: "1.6.1", commit: "0047c57d3e2f1a" };

describe("buildServerInfo (#554)", () => {
  it("a bare server: email sign-in, open sign-up, no extras", () => {
    expect(buildServerInfo({}, build)).toEqual({
      app: "aidj",
      name: "AIDJ",
      version: "1.6.1",
      commit: "0047c57",
      apiVersion: SERVER_INFO_API_VERSION,
      auth: { email: true, github: false, google: false, apple: false, emailCodes: false },
      inviteOnly: false,
      demo: false,
      features: { speakers: false },
      minAppVersion: null,
    });
  });

  it("reports what's configured", () => {
    const info = buildServerInfo(
      {
        AIDJ_SERVER_NAME: "  AIDJ Cloud ",
        AIDJ_MIN_APP_VERSION: "1.0.0",
        GITHUB_CLIENT_ID: "id",
        GITHUB_CLIENT_SECRET: "secret",
        GOOGLE_CLIENT_ID: "id",
        RESEND_API_KEY: "re_key",
        RESEND_FROM_EMAIL: "aidj@example.com",
        INVITE_ONLY: "true",
        VITE_DEMO_MODE: "1",
        MUSIC_ASSISTANT_URL: "http://ma.local:8095",
        MUSIC_ASSISTANT_TOKEN: "tok",
      },
      build,
    );
    expect(info.name).toBe("AIDJ Cloud");
    expect(info.minAppVersion).toBe("1.0.0");
    expect(info.auth).toEqual({ email: true, github: true, google: false, apple: false, emailCodes: true });
    expect(info.inviteOnly).toBe(true);
    expect(info.demo).toBe(true);
    expect(info.features.speakers).toBe(true);
  });

  it("never carries a secret, client id or service address", () => {
    const secrets = ["gh-client-id", "gh-secret", "re_key_123", "http://ma.local:8095", "ma-token", "invitee@example.com"];
    const json = JSON.stringify(
      buildServerInfo(
        {
          GITHUB_CLIENT_ID: secrets[0],
          GITHUB_CLIENT_SECRET: secrets[1],
          RESEND_API_KEY: secrets[2],
          RESEND_FROM_EMAIL: "aidj@example.com",
          MUSIC_ASSISTANT_URL: secrets[3],
          MUSIC_ASSISTANT_TOKEN: secrets[4],
          INVITE_ONLY: "yes",
          INVITE_EMAILS: secrets[5],
        },
        build,
      ),
    );
    for (const s of secrets) expect(json).not.toContain(s);
  });

  it("a dev build or a bad min version doesn't leak through", () => {
    const info = buildServerInfo({ AIDJ_MIN_APP_VERSION: "latest" }, { version: "1.6.1", commit: "dev" });
    expect(info.commit).toBe("dev");
    expect(info.minAppVersion).toBeNull();
    expect(buildServerInfo({ AIDJ_SERVER_NAME: "x".repeat(100) }, build).name).toHaveLength(60);
  });
});
