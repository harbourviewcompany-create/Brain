import type { Metadata, Viewport } from "next";
import { Inter } from "next/font/google";
import "./globals.css";
import "./observatory-refinements.css";
import { RouteFrame } from "@/components/RouteFrame";
import { hostedOperatorAccess } from "@/lib/operator-session";

const inter = Inter({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-inter",
});

export const metadata: Metadata = {
  title: "Brain Observatory",
  description: "Live observatory for the Brain cognitive runtime",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#05080d",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={inter.variable}>
      <body className={inter.className}>
        <RouteFrame showOperatorSignOut={!hostedOperatorAccess()}>{children}</RouteFrame>
      </body>
    </html>
  );
}
