import type { ComponentType } from "react";

declare module "loyaltyWallet/App" {
  const LoyaltyWalletApp: ComponentType<{ embedded?: boolean; onDashboardSummaryChange?: (account: { tier: string; pointsBalance: number | string } | null) => void }>;
  export default LoyaltyWalletApp;
}

declare module "showsDining/App" {
  const ShowsDiningApp: ComponentType<{ embedded?: boolean; initialSection?: "explore" | "reservations" | "campaigns" | "concierge" | "account"; onSectionChange?: (section: "explore" | "reservations" | "campaigns" | "concierge" | "account") => void; onDashboardSummaryChange?: (summary: { reservations: number | null; campaigns: number | null; experiences: number | null }) => void }>;
  export default ShowsDiningApp;
}

declare module "playLimits/App" {
  const PlayLimitsApp: ComponentType<{ embedded?: boolean; onDashboardSummaryChange?: (summary: { configured: boolean; activeSessionStartedAt: string | null } | null) => void }>;
  export default PlayLimitsApp;
}
