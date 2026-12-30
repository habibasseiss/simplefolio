import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

initOpenNextCloudflareForDev();

const personalizedResponseHeaders = [
  {
    key: "Cache-Control",
    value: "private, no-store, no-cache, must-revalidate",
  },
  { key: "CDN-Cache-Control", value: "no-store" },
  { key: "Cloudflare-CDN-Cache-Control", value: "no-store" },
  { key: "Pragma", value: "no-cache" },
  {
    key: "Vary",
    value: "Cookie, CF-Access-Jwt-Assertion, CF-Access-Client-Id, Authorization",
  },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "no-referrer" },
];

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      // Google S2 favicons
      { protocol: "https", hostname: "www.google.com", pathname: "/s2/favicons**" },
      // icon.horse
      { protocol: "https", hostname: "icon.horse" },
      // DuckDuckGo icons
      { protocol: "https", hostname: "icons.duckduckgo.com" },
    ],
  },
  async headers() {
    return [
      {
        // Belt-and-suspenders alongside src/proxy.ts: never allow shared CDN
        // caching for personalized HTML, RSC, Server Actions, or API routes.
        source:
          "/((?!_next/static|_next/image|favicon\\.ico|robots\\.txt|sitemap\\.xml).*)",
        headers: personalizedResponseHeaders,
      },
    ];
  },
};

export default nextConfig;
