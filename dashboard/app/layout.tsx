import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";

// Polices hébergées dans le dépôt : sous-ensemble latin des fichiers variables de
// Google Fonts, licence SIL OFL (app/fonts/OFL-*.txt). Avec next/font/google, chaque
// build les téléchargeait, et selon le réseau de la machine de build Google renvoie
// parfois des URL sans extension que Next 15.5 ne sait pas lire : le build échouait.
const display = localFont({
  src: "./fonts/fraunces-latin.woff2",
  weight: "500 600",
  variable: "--font-display",
  adjustFontFallback: "Times New Roman", // police à empattements, comme next/font/google
});
const mono = localFont({
  src: "./fonts/jetbrains-mono-latin.woff2",
  weight: "400 500",
  variable: "--font-mono",
});

export const metadata: Metadata = {
  title: "DLMM Agent — Terminal",
  description: "Supervision du gestionnaire de liquidité DLMM",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="fr" className={`${display.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
