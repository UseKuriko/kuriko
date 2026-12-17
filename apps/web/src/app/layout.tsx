import type { Metadata, Viewport } from "next";
import { Geist_Mono, Hanken_Grotesk, Rock_Salt } from "next/font/google";
import type { ReactNode } from "react";
import "./globals.css";

// Fonts are downloaded at build time and served from this app, so pages never call out to Google.
const sans = Hanken_Grotesk({ variable: "--font-text", subsets: ["latin"] });
const mono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });
const playful = Rock_Salt({ weight: "400", variable: "--font-playful", subsets: ["latin"] });

export const metadata: Metadata = { title: { default: "Kuriko", template: "%s · Kuriko" } };

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0a0a0a" },
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable} ${playful.variable} h-full`}>
      <body className="flex min-h-full flex-col">{children}</body>
    </html>
  );
}
