import { Heading, Section, Text } from "@react-email/components";
import { EmailButton } from "../shared/button";
import { EmailLayout } from "../shared/layout";
import { colors, fonts } from "../shared/styles";

export function InviteTemplate({ from, email, link }: { from: string; email: string; link: string }) {
  return (
    <EmailLayout previewText="Your invitation to AIDJ" headerSubtitle="You're invited">
      <Heading as="h2" style={{ color: colors.foreground, fontSize: "24px", fontWeight: "600", margin: "0 0 20px 0", fontFamily: fonts.sans }}>
        You&apos;re invited to AIDJ
      </Heading>
      <Text style={text}>{from || "Somebody"} invites you to try AIDJ, a music player with an AI DJ.</Text>
      <Text style={text}>Create your account with this address, {email}. The invitation is only for it.</Text>
      <Section style={{ textAlign: "center", margin: "32px 0" }}>
        <EmailButton href={link} variant="primary">
          Create your account
        </EmailButton>
      </Section>
      <Text style={{ ...text, color: colors.mutedForeground, fontSize: "13px" }}>Not expecting this? Then you can ignore it.</Text>
    </EmailLayout>
  );
}

const text: React.CSSProperties = { color: colors.foreground, fontSize: "15px", lineHeight: "1.6", margin: "0 0 16px 0", fontFamily: fonts.sans };
