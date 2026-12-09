import type { NextConfig } from "next";
import path from "node:path";

const BACKEND_ORIGIN = process.env.BACKEND_ORIGIN || "http://localhost:5000";
const scriptSources = process.env.NODE_ENV === "production"
  ? "'self' 'unsafe-inline'"
  : "'self' 'unsafe-inline' 'unsafe-eval'";
const connectSources = process.env.NODE_ENV === "production"
  ? "'self' https: wss:"
  : "'self' https: wss: http://localhost:5000";

const securityHeaders = [
  {
    key: "Content-Security-Policy",
    value: [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob:",
      "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      `script-src ${scriptSources}`,
      "font-src 'self' data: https://fonts.gstatic.com",
      `connect-src ${connectSources}`,
    ].join("; "),
  },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(self), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  agentRules: false,
  poweredByHeader: false,
  allowedDevOrigins: ["192.168.1.4"],
  turbopack: {
    root: path.join(__dirname),
  },
  async rewrites() {
    return [
      { source: "/api/:path*", destination: `${BACKEND_ORIGIN}/api/:path*` },
      { source: "/uploads/:path*", destination: `${BACKEND_ORIGIN}/uploads/:path*` },
    ];
  },
  async headers() {
    return [
      { source: "/staff/:path*", headers: [...securityHeaders, { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" }] },
      { source: "/:path*", headers: securityHeaders },
    ];
  },
};

export default nextConfig;
