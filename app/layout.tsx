import type { Metadata, Viewport } from "next";
import { Poppins } from "next/font/google";
import { headers } from "next/headers";
import "./globals.css";

const poppins = Poppins({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-poppins",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Tea Time Admin",
  description: "Tea Time field assistant admin",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#ffffff",
  colorScheme: "light",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The middleware sets x-nonce per request (Next applies it to its own scripts and styles).
  // Reading headers() here keeps every page dynamic; the nonce is not echoed into the DOM.
  const nonce = (await headers()).get("x-nonce");
  void nonce;
  return (
    <html lang="en" className={poppins.variable}>
      <body>
        {/* Sidebar shell placeholder; T1.13 adds the nav. */}
        <div data-slot="sidebar-shell">
          <aside aria-label="Sidebar" />
          <div>{children}</div>
        </div>
      </body>
    </html>
  );
}
