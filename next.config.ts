import type { NextConfig } from "next";
import { execSync } from "child_process";

/**
 * App version, date-based: the deploy (build) date in the team timezone (PST,
 * UTC-8, no daylight saving), e.g. "v2026.12.11", plus the short commit so two
 * deploys on the same day can be told apart. Shown in the sidebar footer.
 *
 * The build time is pinned in the environment on first load, so the build's
 * worker processes (which load this file again) all get the same values.
 */
const TEAM_TZ = "Etc/GMT+8";

process.env.__APP_BUILD_TIME ??= new Date().toISOString();
const builtAt = new Date(process.env.__APP_BUILD_TIME);

const [year, month, day] = new Intl.DateTimeFormat("en-CA", {
  timeZone: TEAM_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})
  .format(builtAt)
  .split("-");

const deployedLabel = `${new Intl.DateTimeFormat("en-US", {
  timeZone: TEAM_TZ,
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
}).format(builtAt)} PST`;

function commitShort(): string {
  const fromVercel = (process.env.VERCEL_GIT_COMMIT_SHA ?? "").slice(0, 7);
  if (fromVercel) return fromVercel;
  try {
    return execSync("git rev-parse --short=7 HEAD", { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return "dev";
  }
}

const nextConfig: NextConfig = {
  output: 'standalone',
  serverExternalPackages: ['googleapis'],
  env: {
    APP_VERSION: `v${year}.${month}.${day}`,
    APP_COMMIT: commitShort(),
    APP_DEPLOYED_AT: deployedLabel,
  },
};

export default nextConfig;
