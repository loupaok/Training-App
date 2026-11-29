import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "SP Team Coaching",
    short_name: "SP Team",
    description: "Η πλατφόρμα coaching του SP Team.",
    start_url: "/login",
    display: "standalone",
    background_color: "#0b0b0b",
    theme_color: "#0b0b0b",
    lang: "el",
    icons: [
      { src: "/icons/sp-team-app-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/sp-team-app-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  };
}
